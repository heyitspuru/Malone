Prompt for Development

# Malone — Final E2E Build Spec (rev 1)

## Context

Malone colour-codes Gmail inbox rows by job-application status so the inbox reads as a status board without opening a single email. Personal-use tool (single user, own GCP project, extension loaded unpacked — no Chrome Web Store, no CASA/OAuth verification). Gmail labels are the source of truth for state (free cross-device + mobile sync); the extension is the painter and classifier. LLM (Claude, BYOK) is the decision-maker at each status transition, constrained by a deterministic transition table that code enforces. Heuristics first, LLM only for ambiguity. Locked decisions from ideation review: no LangGraph until the Phase 5 nudge agent, no backend until Phase 4, `gmail.modify` scope only (never `gmail.readonly`), auto-classify freely but never auto-act (drafts, not sends).

## Key design resolutions

| Concern | Resolution |
|---|---|
| Gmail DOM is obfuscated and changes without notice | Anchor all selectors to ARIA roles + `data-*` attributes; every selector lives in one module (`anchors.ts`) with a fallback chain; painting failure degrades silently to no colours, never a broken inbox |
| MutationObserver on Gmail can infinite-loop | Observe `childList`/`subtree` only, **never** `attributes: true` on Gmail's tree; debounce 150ms; our own DOM writes are marked (`data-malone`) and skipped by the observer |
| MV3 service worker is non-persistent (~30s idle kill) | All UI logic in the content script; worker holds only OAuth token refresh + Gmail API calls; all durable state in `chrome.storage.local` + Gmail labels |
| Rejections often arrive in a *new* thread (Workday-style ATS) | Cross-thread matcher: registry pre-filter (sender domain / company-name hit) → LLM match call → confident match attaches thread to existing application; unsure → `unmatched-joblike` colour, never guess |
| LLM could invent states or move backwards | Prompt offers only legal next states from the transition table; code rejects any output outside them; transitions append to a log, never overwrite |
| Whole-inbox auto-scan cost + privacy | Two-stage funnel: cheap local heuristics decide *job-related or not* (sender domains, ATS fingerprints, keyword rules) — only job-candidates ever reach Claude, and only as trimmed subject + snippet (≤ ~1k tokens), never full bodies or attachments |
| Classification misfires must be debuggable | Every classification persists a record: input snapshot (subject + snippet hash), heuristic verdict, model id, prompt version, raw LLM output, chosen state, timestamp — inspectable from the popup's log view |
| Manual correction must win | One-click correction from palette/popup is final for that message: stored as `manual`, excluded from re-classification, and used as a few-shot hint for that thread's future transitions |
| BYOK key custody | `chrome.storage.local`, documented caveat (personal machine, personal tool); never hardcoded, never logged; provider config is base-URL + model-id swappable |

## Stack

| Layer | Choice |
|---|---|
| Extension | WXT (MV3), React 19, TypeScript |
| Inbox integration | Content script painter; selectors isolated in `anchors.ts` (ARIA/`data-*` only) |
| UI surfaces | Injected row stripe + tint; injected right-click palette; extension popup dashboard (React) |
| State store | Gmail labels (`Malone/*`) = source of truth; `chrome.storage.local` = cache + registry + classification log |
| Gmail access | Gmail API via `chrome.identity` OAuth (`gmail.modify` only), own GCP project, self as test user |
| AI | BYOK Anthropic key; Claude Haiku-class default; JSON-schema-validated outputs; model id swappable in one provider config |
| Backend (Phase 4+, not in initial build) | FastAPI + Supabase + Gmail `users.watch`/Pub/Sub + APScheduler |
| Agent (Phase 5 only) | LangGraph, scoped to the nudge composer |

**Manifest permissions**
- Required: `storage`, `identity`, `contextMenus`
- Host: `https://gmail.googleapis.com/*`, `https://api.anthropic.com/*`, content script matched to `https://mail.google.com/*`
- OAuth scope: `https://www.googleapis.com/auth/gmail.modify` — nothing else, ever
- No `offscreen`, no `<all_urls>`, no `history`, no `tabs`

## Data model (`chrome.storage.local`)

```ts
// Gmail labels are canonical state; everything below is cache + metadata.

applications: {
  [appId: string]: {
    company: string; role: string;
    senderDomains: string[];            // grows as matcher attaches threads
    threadIds: string[];                // 1..n threads per application
    state: State;                       // mirror of label, cache only
    alert: boolean;                     // overlay flag, not a linear state
    lastInboundTs: number;              // ghost detection input
    createdAt: number;
  }
}

threads: {
  [threadId: string]: {
    appId: string | null;               // null = unmatched-joblike
    lastClassifiedMessageId: string;
  }
}

transitions: Array<{                    // append-only log, never mutated
  appId: string; threadId: string; messageId: string;
  from: State; to: State;
  source: 'heuristic' | 'llm' | 'manual';
  inputSnapshot: { subject: string; snippetHash: string };
  modelId?: string; promptVersion?: string; rawOutput?: string;
  ts: number;
}>

settings: { apiKey: string; modelId: string; enabledViews: string[] }
syncState: { lastFullScanTs: number }
```

Gmail label set (created on first run): `Malone/Applied`, `Malone/Progressing`, `Malone/Offer`, `Malone/Rejected`, `Malone/Ghosted`, `Malone/Alert`, `Malone/Unmatched`. Terminal transition to `done` removes all `Malone/*` labels from the thread.

## State machine (deterministic module, plain TS)

```
none ──► applied ──► progressing ──► offer ──► done (labels removed)
              │             │
              │             └──► rejected ──► done (labels removed)
              └──► ghosted (Phase 4) ──► nudge drafted (Phase 5) ──► done

alert = overlay flag on any non-terminal state (action demanded of me);
        clearing it restores the underlying pipeline colour.
```

Legal transitions live in one table (`transitions.ts`). The LLM never sees or outputs anything except a choice among the legal next states plus `no_change` and `alert`.

## Classification pipeline

1. **Scan trigger**: content script detects inbox render / new rows (debounced observer) → diff visible `threadId`s against cache → collect threads with unseen messages + untracked threads.
2. **Stage 1 — job filter (local, free)**: sender-domain list (ATS: workday, greenhouse, lever, ashby, icims, smartrecruiters…), subject/snippet keyword rules ("application", "interview", "position", "candidature"…). Non-job mail stops here — Claude never sees it.
3. **Stage 2 — heuristic classifier (local, free)**: rule table for unambiguous patterns — "thank you for applying" → `applied`; "unfortunately / we regret / decided to move forward with other" → `rejected`; "schedule / availability / next round" → `progressing`; "pleased to offer / offer letter" → `offer`. Confident hit → transition directly, `source:'heuristic'`.
4. **Stage 3 — LLM classifier (ambiguous residue only)**:

```
System: You classify job-application emails into workflow states. Respond with JSON only.
User: Thread state: {current_state}. Application: {company} — {role}.
New email — From: {sender} | Subject: {subject} | Snippet: {trimmed_snippet}
Legal next states: {legal_states} | no_change | alert
Return {"state": <one legal value>, "alert": bool, "confidence": 0-1, "reason": "<one line>"}
```

Schema-validated; illegal state or parse failure → thread flagged `needs-review` in popup, no transition. `confidence < 0.6` → same.
5. **Cross-thread matcher** (untracked job-candidate in a new thread): registry pre-filter (domain or fuzzy company-name hit) → LLM call: "Does this email relate to one of these applications: [{appId, company, role, domains}]? Return appId or null." → match attaches threadId to application and classifies as above; null → `Malone/Unmatched` colour + popup review queue.
6. **New application detection**: job-candidate thread matching nothing, with `applied`-pattern content → auto-create application (company/role extracted by the same LLM call), state `applied`.

## UI spec

- **Row treatment**: 3px left border stripe in status colour + ~6–8% background tint of the same hue; applied via injected stylesheet keyed on `data-malone-state` attributes the painter sets per row. Both Gmail light and dark themes verified.
- **Colours** (light-theme hexes, dark variants tuned at build): applied `#f5b301` yellow · progressing `#2e9e5b` green · offer `#8b5cf6` purple · rejected `#d64545` red · ghosted `#3b82c4` blue · alert `#f97316` orange (stripe overrides pipeline colour while active) · unmatched `#9ca3af` grey.
- **Right-click palette**: context menu on a thread row → set/correct status, mark alert handled, untrack thread. Corrections write `source:'manual'` transitions.
- **Popup dashboard**: list of applications (company · role · state chip · last activity · alert badge), filterable by state; needs-review queue (low-confidence + unmatched); classification log viewer (the `transitions` records); settings (API key, model id). No stats/charts — that's out of scope.

## Build order (with gates)

0. **Spikes — gate everything, nothing advances until all three pass:**
   - (a) **Row-anchor spike**: identify thread rows + threadIds via ARIA/`data-*` across Primary tab, category tabs, search results, and label views; survive a Gmail re-render and a window resize; document the anchor chain.
   - (b) **OAuth spike**: `chrome.identity` flow against own GCP project, `gmail.modify` scope, token refresh from a cold service worker.
   - (c) **Label round-trip spike**: create `Malone/*` labels via API, apply to a thread, confirm visible on phone Gmail; remove, confirm gone.
1. **Scaffold** — WXT + React + TS; `anchors.ts`; storage schema; typed message bridge (content ⇄ worker); settings + BYOK; Clear Data (wipe storage + optionally strip all `Malone/*` labels, verified).
2. **Painter + manual mode** — stripe/tint from labels; right-click palette; popup dashboard reading cache. *Fully usable as a manual highlighter at this point.*
3. **Classifier** — stage 1–3 funnel; transitions log; needs-review queue; new-application auto-create.
4. **Cross-thread matcher** — registry pre-filter + LLM match + Unmatched queue.
   — **DAILY-DRIVE GATE (see below) — Phases 5+ locked until passed** —
5. **Backend phase** (formerly Phase 4) — FastAPI + Supabase + `users.watch`/Pub/Sub + APScheduler ghost detection (14-day silence → `ghosted`).
6. **Nudge agent** (formerly Phase 5) — LangGraph composer: read thread → extract context (names, dates, timelines) → decide if nudge appropriate → write personalised draft to Gmail drafts. Never sends.

Cut from the bottom: nudge agent, then backend, are sacrificial; painter, classifier, and matcher are not.

## Initial build checks — DAILY-DRIVE GATE

The extension is "ready to be used and tested" — and advancement phases stay locked — until every box holds:

- [ ] All three spikes documented as passed on a real Chrome profile
- [ ] Colours render correctly in Primary, category tabs, search, and label views; light + dark themes
- [ ] Gmail remains fully functional with the extension on: no frozen tabs, no broken rows, no observer loops (1-hour open-inbox soak test, CPU flat)
- [ ] Painting failure degrades silently (simulate by breaking an anchor: inbox works, colours absent, error logged)
- [ ] Manual palette: set, change, and untrack all round-trip through Gmail labels and survive reload + appear on phone
- [ ] Auto-classification runs on the real inbox; every transition visible in the log with snapshot, source, model id
- [ ] Illegal/unparseable LLM output never transitions state — lands in needs-review
- [ ] Manual correction always wins and is never re-overwritten by the classifier
- [ ] **7 consecutive days of real use**: correction rate ≤ 1-in-10 classifications, zero missed rejections/offers (spot-checked), zero inbox breakage
- [ ] Non-job mail confirmed never sent to Claude (verified via the log: no LLM record exists for non-candidate threads)
- [ ] Claude spend for the week visible from the log and under a few cents
- [ ] Clear Data verified: storage empty, labels stripped, inbox back to stock Gmail

## Acceptance (full project)

- [ ] Inbox reads as a status board: stripe + tint per state, alert overlay, terminal states clean up their labels
- [ ] Confirmation → invite → rejection scenario transitions correctly end-to-end without opening any email
- [ ] Workday-style new-thread rejection flips the original application via the matcher
- [ ] Transitions are append-only; the log reconstructs every state change with its evidence
- [ ] Labels are the single source of truth: deleting the cache and reloading rebuilds correct colours from labels alone
- [ ] BYOK only; key never logged; model swappable via settings
- [ ] (Backend phase) status updates land while Gmail is closed; ghost detection flips 14-day-silent threads
- [ ] (Agent phase) ghosted thread produces a personalised draft in Gmail drafts you would send with minor edits; nothing is ever auto-sent

## Verification

- Spike (a): scroll fast through 200+ rows, switch tabs/views, resize — painter keeps up, observer fires ≤ ~7/s debounced.
- Kill the service worker (chrome://serviceworker-internals) mid-session → next API call recovers token and succeeds.
- Seed test: send yourself three staged emails in one thread (confirmation → invite → rejection) from a test account with ATS-style wording → watch yellow → green → red with no manual input.
- New-thread test: send the "rejection" from a different address referencing the same company/role → matcher attaches and flips the original application.
- Feed the classifier a deliberately weird email (mixed signals) → confidence < 0.6 → needs-review, no transition.
- Correct a classification manually → resend a similar email → classifier does not override the manual state.
- Phone check after every label write during one full day of use.
- Grep the transitions log for any LLM record whose thread failed the stage-1 job filter → must be zero.

## Out of scope (unchanged from ideation review)

Chrome Web Store publication · CASA/OAuth verification · multi-user/team highlights · monetisation · Outlook/Apple Mail/Nylas · user-configurable state machines · attachment-based detection · non-English classification · stats dashboards · auto-sending anything · LangGraph anywhere except the nudge composer.
