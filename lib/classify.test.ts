/**
 * Funnel self-check. Run: `npm test`
 *
 * Cases are drawn from real ATS and newsletter mail, with names replaced. The negatives matter
 * most: the daily-drive gate requires that non-job mail is *never* sent to the LLM, and those
 * newsletters are exactly what a naive "contains the word interview" filter would leak.
 */
import assert from 'node:assert/strict';
import {
  classifyLocal,
  isJobRelated,
  isSharedDomain,
  isCalendarSender,
  companyFrom,
  companyOf,
  hash,
  type MessageMeta,
} from './classify.ts';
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

// --- Flaw 1: platform housekeeping is not an application ---------------------
// An ATS domain used to pass stage 1 on its own, so these all reached the LLM, and the
// talent-community one was auto-labelled Applied by a bare "thank you for your interest in" rule.
const HOUSEKEEPING = [
  msg('Verify your candidate account', 'pearson@myworkday.com'),
  msg('Please confirm your email address', 'no-reply@greenhouse.io'),
  msg('Your password has been reset', 'no-reply@myworkday.com'),
  msg('Your verification code is 482913', 'no-reply@smartrecruiters.com'),
  msg('New jobs matching your profile', 'jobs@lever.co'),
  msg('Job alert: 12 new Software Engineer roles', 'alerts@icims.com'),
  msg('Thank you for joining our Talent Community', 'talent@greenhouse.io'),
  msg('Your account has been created', 'no-reply@myworkday.com'),
];
for (const m of HOUSEKEEPING)
  assert.equal(isJobRelated(m), false, `housekeeping reached the LLM: "${m.subject}"`);

// Interest-only mail now goes to the model instead of being auto-applied.
expect('Thank you for your interest in Stripe', 'a@b.com', 'none', 'ambiguous');
// Real confirmations still resolve for free.
expect('Thank you for applying to Stripe', 'a@b.com', 'none', 'applied');
// A rejection that mentions the talent pool in its body is still a rejection (noise is subject-only).
assert.equal(
  isJobRelated(msg('Your application to Pearson', 'a@b.com', "Unfortunately… we'll keep you in our talent pool")),
  true,
);

// --- Flaw 2: interview traffic that carries no ATS phrase --------------------
const INTERVIEW = [
  msg('Interview availability - Software Engineer', 'priya@pearson.com'),
  msg('Invitation: Technical Interview @ Tue 3pm', 'calendar-notification@google.com'),
  msg("You've been invited to a coding test by Pearson", 'support@hackerrank.com'),
];
for (const m of INTERVIEW) assert.equal(isJobRelated(m), true, `stage 1 dropped an interview: "${m.subject}"`);
// Assessment platforms also send marketing; their sender alone is not enough.
assert.equal(isJobRelated(msg('HackerRank Weekly: top 10 SQL tricks', 'news@hackerrank.com')), false);
// Plural "interviews" stays a newsletter.
assert.equal(isJobRelated(msg('How I scheduled 30 interviews in a month', 'noreply@medium.com')), false);

// Review I1: the widened stage 1 must not let newsletters and platform marketing through.
const STILL_NOT_JOB = [
  msg('5 interview scheduling mistakes recruiters hate', 'news@substack.com'),
  msg('Interview prep masterclass: your invitation to our webinar', 'noreply@medium.com'),
  msg('Your next interview: how to slot it in', 'news@linkedin.com'),
  msg('Join the HackerRank Hiring Challenge', 'events@hackerrank.com'),
  msg('Test your skills this weekend', 'news@hackerrank.com'),
  msg('You are invited: CodeSignal Developer Summit', 'events@codesignal.com'),
];
for (const m of STILL_NOT_JOB) assert.equal(isJobRelated(m), false, `newsletter leaked: "${m.subject}"`);

// Review M8: subjects the noise filter must NOT eat.
assert.equal(isJobRelated(msg('Your application – we have added you to our talent pool', 'a@b.com')), true);
assert.equal(isJobRelated(msg('Your HireVue interview access link', 'noreply@hirevue.com')), true);

// Forward skips, now legal: an offer straight after applying.
expect('We are pleased to offer you the position', 'a@b.com', 'applied', 'offer');

// Review C1: from `none`, only a confirmation is free. Everything else asks the model — the
// broad in-application rules read first-contact marketing as rejections.
expect('Interview invitation for your application', 'a@b.com', 'none', 'ambiguous');
{
  const talent: MessageMeta = {
    ...msg('Thank you for your interest in Pearson', 'no-reply@myworkday.com'),
    body: 'Unfortunately we did not find a matching role right now. Join our talent community to hear about new openings.',
  };
  assert.equal(classifyLocal(talent, 'none').verdict, 'ambiguous', 'first-contact "unfortunately" must not create a Rejected app');
  // The same wording inside a known application is still decided for free.
  assert.equal(classifyLocal(talent, 'applied').verdict, 'heuristic');
}

// A reply in a thread already attached to an application skips stage 1 entirely.
{
  const reply = msg('Re: Software Engineer', 'priya@pearson.com', 'Are you free Tuesday at 3?');
  assert.equal(classifyLocal(reply, 'applied').verdict, 'not-job', 'unattached: stage 1 drops it');
  assert.equal(classifyLocal(reply, 'applied', true).verdict, 'ambiguous', 'attached: goes to the model');
}

// --- Flaw 3: the employer, not the ATS ----------------------------------------
const co = (from: string, subject = '', snippet = '') => companyOf({ from, subject, snippet });
assert.equal(co('Pearson Careers <pearson@myworkday.com>'), 'Pearson');
assert.equal(co('pearson@pearson.wd3.myworkday.com'), 'Pearson');
assert.equal(co('Workday <pearson@myworkday.com>'), 'Pearson', 'display name that is only the ATS is skipped');
assert.equal(co('no-reply@greenhouse.io', 'Thanks for applying to Stripe!'), 'Stripe');
assert.equal(
  co('hccz.fa.sender@workflow.mail.em3.oraclecloud.com', 'CV Reviewed', 'Thank you for your interest in Pearson. We truly'),
  'Pearson',
);
assert.equal(co('Priya Sharma <priya@pearson.com>'), 'Pearson', 'a person on a company domain names the company');
assert.equal(co('careers@stripe.com'), 'Stripe');
assert.equal(co('no-reply@greenhouse.io', 'Update'), 'Unknown', 'never the ATS name');
assert.equal(co('Recruiter <jane.doe@gmail.com>', 'Your application to Acme Corp'), 'Acme Corp');
// Review I7: a calendar invite is not from Google-the-employer.
assert.equal(co('Google Calendar <calendar-notification@google.com>', 'Invitation: Technical Interview @ Tue'), 'Unknown');
assert.equal(co('Google Calendar <calendar-notification@google.com>', 'Invitation: Interview with Pearson @ Tue'), 'Pearson');
assert.ok(isCalendarSender('Google Calendar <calendar-notification@google.com>'));
assert.ok(!isCalendarSender('Google Careers <careers@google.com>'), 'Google the employer stays Google');
// Review M4: Greenhouse's real sending domain is an ATS, not a company.
assert.equal(co('no-reply@us.greenhouse-mail.io', 'Thanks for applying to Stripe!'), 'Stripe');

assert.ok(isSharedDomain('myworkday.com'));
assert.ok(isSharedDomain('gmail.com'));
assert.ok(!isSharedDomain('pearson.wd3.myworkday.com'), 'per-employer ATS subdomains stay learnable');
assert.ok(!isSharedDomain('pearson.com'));

// --- Helpers ------------------------------------------------------------------
assert.equal(companyFrom('careers@stripe.com'), 'Stripe');
assert.equal(companyFrom('no-reply@myworkday.com'), 'Myworkday');
assert.equal(companyFrom('hr@tcs.co.in'), 'Tcs');
assert.equal(hash('abc'), hash('abc'));
assert.notEqual(hash('abc'), hash('abd'));

console.log('classifier funnel: all checks passed');
