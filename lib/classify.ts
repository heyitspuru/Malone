// Explicit .ts extension: this module is loaded directly by `npm test` under Node's type
// stripping, which does no extension resolution. Vite handles it fine in the bundle.
import { canTransition, type LabelledState, type State } from './state.ts';

/**
 * Stages 1 and 2 of the funnel: local, free, and the only thing standing between the user's
 * whole inbox and an LLM. Pure functions — see classify.test.ts, which runs them against real
 * subject lines.
 *
 * Bias differs per stage on purpose:
 *  - Stage 1 must not leak non-job mail to the LLM (a gate requirement), so it demands a strong
 *    application-shaped phrase rather than loose words like "job" or "interview" — newsletters
 *    are full of those.
 *  - Stage 2 must not guess. Anything less than unambiguous falls through to the LLM.
 */

export type MessageMeta = {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  /**
   * Trimmed message text, fetched only after stage 1 has established the mail is job-related.
   * Empty during stage 1 by design — see `fetchBody` in gmail.ts for why the snippet alone is
   * not enough to detect a rejection.
   */
  body?: string;
  ts: number;
  /** Carries Gmail's SENT label: the user's own message, never evidence about the employer. */
  sent?: boolean;
};

/** Everything the classifier is allowed to read, in one place. */
export function textOf(msg: Pick<MessageMeta, 'subject' | 'snippet' | 'body'>): string {
  return `${msg.subject}\n${msg.snippet}\n${msg.body ?? ''}`;
}

/** Applicant tracking systems. Mail from these is job-related by definition. */
export const ATS_DOMAINS = [
  'myworkday.com',
  'myworkdayjobs.com',
  'workday.com',
  'greenhouse.io',
  'lever.co',
  'ashbyhq.com',
  'icims.com',
  'smartrecruiters.com',
  'taleo.net',
  'successfactors.com',
  'jobvite.com',
  'workable.com',
  'breezy.hr',
  'bamboohr.com',
  'recruitee.com',
  'teamtailor.com',
  'avature.net',
  'eightfold.ai',
  'phenompeople.com',
  'oraclecloud.com',
  'brassring.com',
  'hire.lever.co',
  'greenhouse-mail.io', // Greenhouse's real sending domain: no-reply@us.greenhouse-mail.io
];

/**
 * Assessment and interview-scheduling platforms. Unlike an ATS, these also send marketing, so a
 * sender match only counts alongside an invitation-shaped subject — see isJobRelated.
 */
export const ASSESSMENT_DOMAINS = [
  'hackerrank.com',
  'hackerrankforwork.com',
  'codility.com',
  'codesignal.com',
  'hirevue.com',
  'shl.com',
  'mettl.com',
  'testgorilla.com',
  'karat.com',
  'goodtime.io',
  'modernloop.io',
];

/** Senders shared by many employers: never evidence of *which* employer. */
const SHARED_DOMAINS = ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com'];

/**
 * Calendar notifications come from the calendar provider's own domain. `google.com` itself
 * can't be shared (Google is an employer), so these are matched by address.
 */
const CALENDAR_SENDER = /\bcalendar-notification@google\.com\b|@calendly\.com\b|@[\w.-]*\.calendly\.com\b/i;
export const isCalendarSender = (from: string) => CALENDAR_SENDER.test(from);

const onDomain = (domain: string, list: string[]) =>
  list.some((d) => domain === d || domain.endsWith(`.${d}`));

/**
 * True when a domain says nothing about the employer: an ATS root (`myworkday.com`), an
 * assessment platform, or webmail. Learning one of these into an application's `senderDomains`
 * made every Workday email a candidate for every Workday application. A per-employer subdomain
 * (`pearson.wd3.myworkday.com`) is specific and stays learnable.
 */
export function isSharedDomain(domain: string): boolean {
  return [...ATS_DOMAINS, ...ASSESSMENT_DOMAINS, ...SHARED_DOMAINS].includes(domain);
}

/**
 * Subjects that are job-platform housekeeping, not an application: accounts, codes, alerts,
 * talent-community sign-ups. Checked against the SUBJECT only, and before the ATS-domain pass —
 * an ATS sends these too. Subject-only on purpose: rejection bodies routinely say "we'll keep you
 * in our talent pool", and that must not hide the rejection.
 */
const NOISE: RegExp[] = [
  /\bverify\s+(your\s+)?(\w+\s+)?(e-?mail|account|identity)\b/i, // "verify your candidate account"
  /\b(confirm|activate)\s+your\s+(\w+\s+)?(e-?mail|account)\b/i,
  /\bpassword\b/i,
  // Not "access link": HireVue sends "Your interview access link".
  /\b(verification|security|sign[\s-]?in|log[\s-]?in|one[\s-]time)\s+(code|link|pin)\b/i,
  /\bOTP\b/,
  /\baccount\s+(has\s+been\s+)?(created|activated)\b/i,
  /\bjob\s+alerts?\b/i,
  /\b(jobs?|roles?|opportunities|openings)\s+(you\s+(may|might)\s+(like|be\s+interested)|for\s+you|matching\s+your)\b/i,
  /\brecommended\s+(jobs|roles|for\s+you)\b/i,
  /\bnew\s+(jobs|roles|openings)\b/i,
  // Not bare "talent pool": "Your application – we have added you to our talent pool" is a
  // rejection subject. Only an invitation to join one is housekeeping.
  /\btalent\s+(community|network)\b/i,
  /\bjoin\s+our\s+talent\s+pool\b/i,
  /\b(complete|update)\s+your\s+(candidate\s+)?profile\b/i,
];

export function isNoise(subject: string): boolean {
  return NOISE.some((re) => re.test(subject));
}

/**
 * Phrases that mean "this is about MY application", not "this mentions jobs".
 * Deliberately possessive/transactional: "I Failed 200+ Interviews" (a newsletter) must not
 * match, while "Thanks for applying to Stripe!" must.
 */
const APPLICATION_SHAPED: RegExp[] = [
  /\byour\s+(job\s+)?applicat(ion|ions)\b/i,
  /\bjob\s+applicat(ion|ions)\b/i,
  /\bapplication\s+(to|for|status|update|received|confirmed|submitted)\b/i,
  // "Application: Progress update", "Application — status" — punctuation between the two words
  // is common in ATS subject lines and defeats the \s+ patterns above.
  /\bapplicat(ion|ions)\b[\s:—–-]+\b(update|status|progress|result)/i,
  /\bthank(s|\s+you)?\s+(you\s+)?for\s+(applying|your\s+application|your\s+interest\s+in)/i,
  /\bwe(\s+have)?\s+received\s+your\b/i,
  /\bconfirming\s+your\b.{0,30}\bapplication\b/i,
  /\byour\s+candidat(ure|acy)\b/i,
  /\bwe\s+(regret|are\s+unable|have\s+decided|will\s+not\s+be)\b/i,
  /\bmov(e|ing)\s+forward\s+with\s+other\b/i,
  /\bnot\s+(been\s+)?(selected|shortlisted|successful)\b/i,
  /\bposition\s+(has\s+been\s+)?(cancelled|canceled|closed|filled|withdrawn)\b/i,
  // Not "scheduling": "5 interview scheduling mistakes recruiters hate" is a newsletter. Real
  // scheduling mail ("Please schedule your interview") is caught by the schedule…interview rule.
  /\b(interview|assessment|screening)\s+(invitation|invite|request|scheduled)\b/i,
  // Word order matters and both directions occur. Without this, "We would like to invite you
  // to an interview" was dropped by stage 1 as non-job — silently discarding the single most
  // important email the tool exists to catch.
  /\b(invite|inviting)\s+you\b.{0,40}\b(interview|assessment|position|role|next\s+round)\b/i,
  /\b(select|choose|book|pick)\b.{0,30}\b(time\s+slot|interview\s+time|a\s+time|availability)\b/i,
  /\b(schedule|book|confirm)\b.{0,25}\b(interview|call\s+with)\b/i,
  /\b(pleased|delighted|happy)\s+to\s+offer\b/i,
  /\boffer\s+letter\b/i,
  /\bnext\s+(round|steps?|stage)\b/i,
  /\bcv\s+reviewed\b/i,
  /\bpending\s+tasks?\b/i,
  /\bhiring\s+team\b/i,
  // Recruiter-direct mail and calendar invites carry no ATS phrase at all. Addressed or
  // calendar-shaped forms only: a loose "interview … scheduling" let "5 interview scheduling
  // mistakes recruiters hate" through, and newsletters must never reach the LLM.
  /^(updated\s+)?invitation:.*\binterview\b/i, // Google Calendar: "Invitation: Technical Interview @ Tue"
  /\binterview\s+(availability|invitation|slot|confirmation)\b/i,
  /\byour\s+interview\b/i,
];

/** Assessment-platform mail counts only when it is an invitation to the candidate, not marketing. */
const INVITE_SHAPED =
  /\binvited\s+to\s+(take|complete|a|an|the)\b|\binvitation\s+to\s+(take|complete)\b|\byour\s+(\w+\s+)?(online\s+)?(test|assessment|coding\s+(test|challenge)|interview)\b|\bassessment\s+invitation\b/i;

/** Stage 1. True means "may reach the LLM"; false means it never does. */
export function isJobRelated(msg: Pick<MessageMeta, 'from' | 'subject' | 'snippet'>): boolean {
  if (isNoise(msg.subject)) return false;

  const domain = domainOf(msg.from);
  if (domain && onDomain(domain, ATS_DOMAINS)) return true;
  if (domain && onDomain(domain, ASSESSMENT_DOMAINS) && INVITE_SHAPED.test(msg.subject)) return true;

  // Metadata only, deliberately — NOT textOf(). Stage 1 decides whether a body may be fetched
  // at all, so it must reach its verdict without one. Widening it to the body would also loosen
  // the filter, and stage 1's job is to stay tight.
  const text = `${msg.subject}\n${msg.snippet}`;
  return APPLICATION_SHAPED.some((re) => re.test(text));
}

export function domainOf(from: string): string | null {
  return /@([^\s>@]+)/.exec(from)?.[1]?.toLowerCase() ?? null;
}

/**
 * Stage 2, priority-ordered. Rejection is checked first on purpose: rejection mail routinely
 * opens with "thank you for applying" before the bad news, so an applied-rule tested first
 * would mislabel it.
 */
const RULES: { state: LabelledState; patterns: RegExp[] }[] = [
  {
    state: 'rejected',
    patterns: [
      /\bwe\s+regret\s+to\s+inform\b/i,
      /\bunfortunately\b/i,
      /\bmov(e|ing)\s+forward\s+with\s+other\b/i,
      /\bnot\s+(been\s+)?(selected|shortlisted|successful|moving\s+forward)\b/i,
      /\bwe\s+(have\s+)?decided\s+not\s+to\b/i,
      /\bposition\s+(has\s+been\s+)?(cancelled|canceled|closed|filled|withdrawn)\b/i,
      /\bwill\s+not\s+be\s+(moving|progressing|proceeding)\b/i,
      /\bno\s+longer\s+under\s+consideration\b/i,
    ],
  },
  {
    state: 'offer',
    patterns: [
      /\b(pleased|delighted|happy|excited)\s+to\s+offer\b/i,
      /\boffer\s+letter\b/i,
      /\byour\s+(job\s+)?offer\b/i,
      /\bwe'?d?\s+like\s+to\s+offer\s+you\b/i,
    ],
  },
  {
    state: 'progressing',
    // Every pattern here must imply an INVITATION aimed at the candidate. Two rules were
    // removed after they mislabelled real mail, and both failures had the same shape — a phrase
    // that appears in mail which is not actually progress:
    //   "next steps"  — boilerplate in application *confirmations* ("we'll be in touch about
    //                   next steps"), which made an Amex acknowledgement look like an advance.
    //   "cv reviewed" — Pearson's subject line on a *rejection* ("your profile has been
    //                   carefully reviewed… unfortunately").
    // A subject line must never be able to outrank the body's actual verdict.
    patterns: [
      /\b(interview|assessment|screening)\s+(invitation|invite|request|scheduled)\b/i,
      /\b(invite|inviting|invitation)\b.{0,40}\b(interview|assessment|next\s+round)\b/i,
      /\b(schedule|book|confirm)\b.{0,25}\b(interview|call\s+with|chat\s+with)\b/i,
      /\bplease\s+(select|choose|pick)\b.{0,30}\b(time|slot|availability)\b/i,
      /\byour\s+availability\b/i,
      /\bmoving\s+(you\s+)?forward\s+(with|to)\s+(you|your|the\s+next)\b/i,
      /\bshortlisted\b/i,
      /\bcomplete\s+(an?\s+)?(online\s+)?assessment\b/i,
    ],
  },
  {
    state: 'applied',
    patterns: [
      /\bthank(s|\s+you)?\s+(you\s+)?for\s+applying\b/i,
      /\bwe(\s+have)?\s+received\s+your\s+(job\s+)?application\b/i,
      /\bapplication\s+(received|confirmed|submitted|successful(ly)?\s+submitted)\b/i,
      /\bconfirming\s+your\b.{0,30}\bapplication\b/i,
      // NOT bare "thank you for your interest in": talent-community sign-ups and marketing open
      // with exactly that phrase. It still clears stage 1, so the model decides those.
      /\bapplication\s+to\b.{0,40}\bconfirmed\b/i,
    ],
  },
];

export type Verdict =
  | { verdict: 'not-job' }
  | { verdict: 'heuristic'; state: LabelledState }
  | { verdict: 'ambiguous' };

/**
 * Runs stages 1 and 2. `ambiguous` is the only outcome that costs money.
 *
 * A heuristic hit that would be an illegal transition from `current` is downgraded to
 * ambiguous rather than dropped — e.g. an "application received" auto-reply arriving after an
 * interview invite shouldn't drag the thread backwards, but it is worth a second opinion.
 */
export function classifyLocal(msg: MessageMeta, current: State, knownJob = false): Verdict {
  // A thread already attached to an application is job mail whatever its latest reply says —
  // "Are you free Tuesday at 3?" carries no application phrase, and dropping it here is what
  // left applications stuck on Applied.
  if (!knownJob && !isJobRelated(msg)) return { verdict: 'not-job' };

  const text = textOf(msg);
  for (const rule of RULES) {
    if (!rule.patterns.some((re) => re.test(text))) continue;
    if (current === rule.state) return { verdict: 'heuristic', state: rule.state }; // no-op, caller skips
    // From `none`, only a confirmation is decided for free. The other rules ("unfortunately",
    // "your availability") were written to judge mail INSIDE a known application; on first
    // contact they read talent-community and marketing mail as rejections and would create an
    // application with no second opinion. The model, which knows what isn't an application,
    // decides those.
    if (current === 'none' && rule.state !== 'applied') return { verdict: 'ambiguous' };
    return canTransition(current, rule.state)
      ? { verdict: 'heuristic', state: rule.state }
      : { verdict: 'ambiguous' };
  }
  return { verdict: 'ambiguous' };
}

/** Cheap non-crypto hash. Records *what was seen* without storing the text itself. */
export function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const GENERIC_NAME =
  /\b(careers?|recruit(ing|ment|er)?|talent(\s+acquisition)?|hiring(\s+team)?|jobs?|team|hr|people|human\s+resources|notifications?|no-?reply|do-?not-?reply|via|workday|greenhouse|lever|ashby|icims|smartrecruiters|taleo|successfactors|jobvite|workable|oracle|the)\b/gi;

const GENERIC_LABEL = new Set([
  'mail', 'email', 'em', 'emails', 'jobs', 'careers', 'career', 'hire', 'hiring', 'app', 'apps',
  'boards', 'us', 'eu', 'uk', 'in', 'workflow', 'sender', 'notifications', 'noreply', 'no-reply',
  'donotreply', 'do-not-reply', 'info', 'hello', 'support', 'talent', 'recruiting', 'team', 'hr',
  'www', 'mx', 'smtp', 'reply', 'bounce', 'system', 'admin', 'candidates', 'candidate',
]);

const usable = (label: string) => /^[a-z][a-z-]{1,30}$/i.test(label) && !GENERIC_LABEL.has(label.toLowerCase());
const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The employer behind a message — the matcher's main key, so it must not be the ATS.
 * `companyFrom` alone named every Workday application "Myworkday", which then matched every
 * Workday email by name and none of the company's own recruiters.
 *
 * Direct mail (`careers@stripe.com`, `priya@pearson.com`) is named by its domain — the display
 * name there is often a person. Platform mail is named, in order, by the display name with
 * platform words stripped ("Pearson Careers" → Pearson), the ATS subdomain or mailbox
 * (`pearson.wd3.myworkday.com`, `pearson@myworkday.com`), then a phrase in the text ("interest in
 * Pearson"). Webmail recruiters only get the phrase. Nothing usable → "Unknown", never the ATS.
 */
export function companyOf(msg: Pick<MessageMeta, 'from' | 'subject' | 'snippet' | 'body'>): string {
  const domain = domainOf(msg.from);
  if (!domain) return 'Unknown';
  const root = [...ATS_DOMAINS, ...ASSESSMENT_DOMAINS].find((d) => domain === d || domain.endsWith(`.${d}`));
  // Calendar invites name the calendar provider, not the employer: phrase only, like webmail.
  const webmail = SHARED_DOMAINS.includes(domain) || isCalendarSender(msg.from);
  if (!root && !webmail) return companyFrom(msg.from);

  if (root) {
    const display = /^\s*"?([^"<@]+?)"?\s*</.exec(msg.from)?.[1] ?? '';
    const name = display.replace(GENERIC_NAME, ' ').replace(/[^\w&.'-]+/g, ' ').trim();
    if (name.length >= 2) return name;

    const sub = domain.slice(0, -root.length).split('.').find(usable);
    if (sub) return titleCase(sub);
    const local = /([^\s<"]+)@/.exec(msg.from)?.[1] ?? '';
    if (usable(local)) return titleCase(local);
  }

  const text = `${msg.subject}\n${msg.body || msg.snippet}`;
  const said =
    // Case-sensitive on purpose (the capital marks the name), so the keywords take either case:
    // subjects are often Title Case ("Interview with Pearson").
    /\b(?:[Ii]nterest\s+[Ii]n|[Aa]pplying\s+(?:[Tt]o|[Ww]ith|[Aa]t)|[Oo]pportunities\s+[Ww]ith|[Aa]pplication\s+(?:[Tt]o|[Ww]ith|[Aa]t)|[Ii]nterview\s+(?:[Ww]ith|[Aa]t))\s+([A-Z][\w&'-]*(?:[ \t]+[A-Z][\w&'-]*){0,2})/.exec(text)?.[1];
  if (said && !/\b(Engineer|Developer|Intern|Analyst|Manager|Apprentice|Associate|Position|Role)\b/.test(said))
    return said.replace(/[.!,]+$/, '');
  return 'Unknown';
}

/** Best-effort company name from a sender domain, for auto-created applications. */
export function companyFrom(from: string): string {
  const domain = domainOf(from);
  if (!domain) return 'Unknown';
  const parts = domain.split('.').filter((p) => !['com', 'co', 'uk', 'in', 'io', 'net', 'org'].includes(p));
  const name = parts[parts.length - 1] ?? domain;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
