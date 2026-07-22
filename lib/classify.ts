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
];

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
  /\b(interview|assessment|screening)\s+(invitation|invite|request|scheduled|scheduling)\b/i,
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
];

/** Stage 1. True means "may reach the LLM"; false means it never does. */
export function isJobRelated(msg: Pick<MessageMeta, 'from' | 'subject' | 'snippet'>): boolean {
  const domain = domainOf(msg.from);
  if (domain && ATS_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return true;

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
      /\bthank(s|\s+you)?\s+for\s+your\s+interest\s+in\b/i,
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
export function classifyLocal(msg: MessageMeta, current: State): Verdict {
  if (!isJobRelated(msg)) return { verdict: 'not-job' };

  const text = textOf(msg);
  for (const rule of RULES) {
    if (!rule.patterns.some((re) => re.test(text))) continue;
    if (current === rule.state) return { verdict: 'heuristic', state: rule.state }; // no-op, caller skips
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

/** Best-effort company name from a sender domain, for auto-created applications. */
export function companyFrom(from: string): string {
  const domain = domainOf(from);
  if (!domain) return 'Unknown';
  const parts = domain.split('.').filter((p) => !['com', 'co', 'uk', 'in', 'io', 'net', 'org'].includes(p));
  const name = parts[parts.length - 1] ?? domain;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
