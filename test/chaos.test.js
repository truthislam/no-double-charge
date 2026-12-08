// The proof. Hundreds of orders, random network failures, lost replies, server
// crashes, double clicks and customers re-typing their card. Then count the money.
//
// The same harness is run against the naive checkout and MUST find double charges
// there. A test that cannot fail proves nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, token } from './helpers.js';
import { seededRandom } from '../src/fake-processor.js';
import { createNaiveService } from '../src/naive.js';

const ORDERS = 300;

async function runChaos(factory, seed) {
  const rand = seededRandom(seed);
  const orders = Object.fromEntries(Array.from({ length: ORDERS }, (_, i) => [`o${i}`, 500 + i]));
  const { svc, proc } = setup({
    orders, factory,
    processor: { failBefore: 0.2, loseResponse: 0.25, random: rand },
    hooks: { afterCharge: () => { if (rand() < 0.1) throw new Error('simulated crash'); } },
  });

  await Promise.all(Object.keys(orders).map(async (id) => {
    let t = token(rand() < 0.1 ? 'tok_decline' : 'tok');
    for (let tries = 0; tries < 8; tries++) {
      const roll = rand();
      let results;
      if (roll < 0.2) results = await Promise.allSettled([svc.checkout(id, t), svc.checkout(id, t)]); // double click
      else results = await Promise.allSettled([svc.checkout(id, t)]);
      const statuses = results.map((r) => (r.status === 'fulfilled' ? r.value.status : 'error'));
      if (statuses.includes('paid')) return;
      // What a real customer does next: after an error or a decline, re-type the card.
      if (statuses.some((s) => s === 'failed' || s === 'declined' || s === 'error') || rand() < 0.3) t = token();
    }
  }));

  // The nightly job: resolve anything still unknown.
  proc.failBefore = 0; proc.loseResponse = 0;
  for (let i = 0; i < 5; i++) await svc.reconcile().catch(() => {});

  const counts = Object.keys(orders).map((id) => proc.chargesForOrder(id));
  return {
    doubleCharged: counts.filter((c) => c.length > 1).length,
    wrongAmount: counts.flat().filter((c) => c.amount !== orders[c.metadata.orderId]).length,
    paid: counts.filter((c) => c.length === 1).length,
  };
}

for (const seed of [1, 2, 3]) {
  test(`chaos seed ${seed}: ${ORDERS} orders, no order is ever charged twice`, async () => {
    const r = await runChaos(undefined, seed);
    assert.equal(r.doubleCharged, 0);
    assert.equal(r.wrongAmount, 0);
    assert.ok(r.paid > ORDERS * 0.9, `most orders end up paid (${r.paid})`);
  });
}

test('control: the same chaos DOES catch double charges in the naive checkout', async () => {
  const r = await runChaos(createNaiveService, 1);
  assert.ok(r.doubleCharged > 0, `naive checkout double-charged ${r.doubleCharged} orders`);
  console.log(`  naive checkout double-charged ${r.doubleCharged} of ${ORDERS} orders`);
});
