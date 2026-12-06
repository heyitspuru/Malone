/**
 * Self-check for the transition table. Run: `npm test`
 * No framework on purpose — this is one file of asserts over pure functions.
 */
import assert from 'node:assert/strict';
import {
  LEGAL,
  GHOST_AFTER_MS,
  canTransition,
  dueForGhost,
  legalNext,
  labelFor,
  stateFromLabel,
  type State,
} from './state.ts';

const STATES = Object.keys(LEGAL) as State[];

// Every target of every transition must itself be a known state — catches typos in the table.
for (const [from, tos] of Object.entries(LEGAL))
  for (const to of tos)
    assert.ok(STATES.includes(to), `${from} -> ${to}: unknown target state`);

// The pipeline the spec draws.
assert.ok(canTransition('none', 'applied'));
assert.ok(canTransition('applied', 'progressing'));
assert.ok(canTransition('progressing', 'offer'));
assert.ok(canTransition('offer', 'done'));
assert.ok(canTransition('progressing', 'rejected'));
assert.ok(canTransition('rejected', 'done'));

// Rejection straight from applied — the common case, and the documented deviation.
assert.ok(canTransition('applied', 'rejected'));

// Forward skips: intermediate mail is often never seen.
assert.ok(canTransition('applied', 'offer'));
assert.ok(canTransition('none', 'progressing'));
assert.ok(canTransition('none', 'offer'));
assert.ok(canTransition('none', 'rejected'));
assert.ok(canTransition('ghosted', 'offer'));

// No going backwards — this is the injection guard.
assert.ok(!canTransition('rejected', 'applied'));
assert.ok(!canTransition('rejected', 'progressing'));
assert.ok(!canTransition('offer', 'progressing'));
assert.ok(!canTransition('offer', 'applied'));
assert.ok(!canTransition('progressing', 'applied'));
assert.ok(!canTransition('none', 'ghosted')); // nothing to be ghosted on
assert.ok(!canTransition('done', 'applied'));

// done is terminal: nothing leaves it.
assert.equal(legalNext('done').length, 0);

// No state may transition to itself; "nothing changed" is `no_change`, not a transition.
for (const s of STATES) assert.ok(!canTransition(s, s), `${s} -> ${s} must be illegal`);

// Labels round-trip for every labelled state, and the unlabelled ones stay unlabelled.
for (const s of STATES) {
  const label = labelFor(s);
  if (s === 'none' || s === 'done') assert.equal(label, null, `${s} must carry no label`);
  else {
    assert.ok(label, `${s} must have a label`);
    assert.equal(stateFromLabel(label), s, `${label} must map back to ${s}`);
  }
}

// Labels we don't own are not our states.
assert.equal(stateFromLabel('Job application tracker'), null);
assert.equal(stateFromLabel('IMPORTANT'), null);
assert.equal(stateFromLabel('Malone/Unmatched'), null); // not a pipeline state

// --- Ghosted sweep ------------------------------------------------------------
{
  const now = 100 * 86_400_000;
  const days = (d: number) => now - d * 86_400_000;
  const due = dueForGhost(
    {
      stale: { state: 'applied', lastInboundTs: days(15) },
      staleInterview: { state: 'progressing', lastInboundTs: days(20) },
      fresh: { state: 'applied', lastInboundTs: days(13) },
      rejected: { state: 'rejected', lastInboundTs: days(60) }, // closed: never ghosted
      already: { state: 'ghosted', lastInboundTs: days(60) },
      offer: { state: 'offer', lastInboundTs: days(60) }, // ball is in the candidate's court
      unknown: { state: 'applied', lastInboundTs: 0 }, // never recorded is not "silent since 1970"
    },
    now,
  );
  assert.deepEqual(due.sort(), ['stale', 'staleInterview']);
  assert.equal(GHOST_AFTER_MS, 14 * 86_400_000);
}

console.log('state machine: all checks passed');
