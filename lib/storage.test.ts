/**
 * Self-check for the storage write queue. Run: `npm test`
 *
 * chrome.storage has no atomic update, so `get` -> mutate -> `set` loses records whenever two
 * sequences interleave. The transitions log is the audit trail the daily-drive gate rests on,
 * so a silently dropped record is the worst failure mode here — this pins that it can't happen.
 */
import assert from 'node:assert/strict';
import { atomic, isFinalAt } from './storage.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A store whose read and write are separated by a delay — exactly the shape of the real bug.
let store: number[] = [];
const readModifyWrite = async (value: number) => {
  const snapshot = [...store];
  await sleep(5); // another writer gets in here
  snapshot.push(value);
  store = snapshot;
};

// Unserialised: concurrent read-modify-write loses records.
store = [];
await Promise.all([1, 2, 3, 4, 5].map(readModifyWrite));
assert.ok(store.length < 5, `expected lost updates without the queue, got ${store.length}`);

// Serialised: every record survives, in order.
store = [];
await Promise.all([1, 2, 3, 4, 5].map((v) => atomic(() => readModifyWrite(v))));
assert.deepEqual(store, [1, 2, 3, 4, 5], 'queue must preserve every append, in order');

// A thrown operation must not wedge the queue for everything after it.
store = [];
const failed = atomic(async () => {
  throw new Error('boom');
}).catch(() => 'caught');
await Promise.all([failed, atomic(() => readModifyWrite(9))]);
assert.equal(await failed, 'caught');
assert.deepEqual(store, [9], 'a rejected operation must not block later ones');



// --- Reentrancy: a nested atomic() must not deadlock --------------------------
// The obvious way to fix a lost-update finding is to wrap an outer function in atomic() — but
// that outer function already awaits atomic() helpers. Nesting must run inline, not wait for a
// slot that can never open.
{
  store = [];
  const nested = atomic(async () => {
    await atomic(() => readModifyWrite(1));
    await atomic(() => readModifyWrite(2));
    return 'done';
  });
  const settled = await Promise.race([nested, sleep(500).then(() => 'DEADLOCK')]);
  assert.equal(settled, 'done', 'nested atomic() must not deadlock');
  assert.deepEqual(store, [1, 2]);
}

// The queue must still be usable afterwards.
store = [];
await atomic(() => readModifyWrite(7));
assert.deepEqual(store, [7], 'queue still works after a nested call');

// --- Manual corrections: final at their message, not forever -----------------
{
  const t = (threadId: string, messageId: string, source: 'manual' | 'llm' = 'manual') => ({
    appId: '', threadId, messageId, from: 'applied' as const, to: 'rejected' as const, source,
    inputSnapshot: { subject: '', snippetHash: '' }, ts: 0,
  });
  const log = [t('t1', 'm5'), t('legacy', ''), t('t2', 'm9', 'llm')];
  assert.equal(isFinalAt(log, 't1', 'm5'), true, 'never overwrite a correction at its own message');
  assert.equal(isFinalAt(log, 't1', 'm6'), false, 'a newer message must be classified');
  assert.equal(isFinalAt(log, 'legacy', 'anything'), true, 'pre-messageId corrections stay frozen');
  assert.equal(isFinalAt(log, 't2', 'm9'), false, 'only manual records count');
  assert.equal(isFinalAt([t('', '')], 'x', 'm1'), false, 'a merge record (no thread) freezes nothing');
}
console.log('storage write queue: all checks passed');
