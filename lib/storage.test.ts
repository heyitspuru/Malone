/**
 * Self-check for the storage write queue. Run: `npm test`
 *
 * chrome.storage has no atomic update, so `get` -> mutate -> `set` loses records whenever two
 * sequences interleave. The transitions log is the audit trail the daily-drive gate rests on,
 * so a silently dropped record is the worst failure mode here — this pins that it can't happen.
 */
import assert from 'node:assert/strict';
import { atomic } from './storage.ts';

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

console.log('storage write queue: all checks passed');
