import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, token } from './helpers.js';

test('pays once on the happy path, at the server price', async () => {
  const { svc, proc } = setup();
  const r = await svc.checkout('o1', token());
  assert.equal(r.status, 'paid');
  assert.equal(proc.charges.length, 1);
  assert.equal(proc.charges[0].amount, 1999);
});

test('double click: two simultaneous requests, one charge', async () => {
  const { svc, proc } = setup();
  const t = token();
  const [a, b] = await Promise.all([svc.checkout('o1', t), svc.checkout('o1', t)]);
  assert.equal(a.chargeId, b.chargeId);
  assert.equal(proc.charges.length, 1);
});

test('reply lost after the charge, retry with the same token: one charge', async () => {
  const { svc, proc } = setup({ processor: { loseResponse: 1 } });
  const t = token();
  assert.equal((await svc.checkout('o1', t)).status, 'processing'); // unknown, NOT failed
  proc.loseResponse = 0;
  assert.equal((await svc.checkout('o1', t)).status, 'paid');
  assert.equal(proc.charges.length, 1);
});

test('reply lost, customer re-types their card (new token): still one charge', async () => {
  const { svc, proc } = setup({ processor: { loseResponse: 1 } });
  await svc.checkout('o1', token());
  proc.loseResponse = 0;
  const r = await svc.checkout('o1', token()); // new card token, new key
  assert.equal(r.status, 'paid');
  assert.equal(proc.charges.length, 1, 'the first attempt was resolved, the new card never charged');
});

test('server crashes after the charge, before saving it: retry and reconcile recover it', async () => {
  let crash = true;
  const { svc, proc, db } = setup({ hooks: { afterCharge: () => { if (crash) throw new Error('simulated crash'); } } });
  const t = token();
  await assert.rejects(svc.checkout('o1', t), /simulated crash/);
  assert.equal(db.prepare("SELECT status FROM orders WHERE id='o1'").get().status, 'unpaid');
  crash = false;
  const [r] = await svc.reconcile();
  assert.equal(r.status, 'paid');
  assert.equal(proc.charges.length, 1);
  assert.equal((await svc.checkout('o1', token())).alreadyPaid, true);
  assert.equal(proc.charges.length, 1);
});

test('a definite decline frees the order for another card', async () => {
  const { svc, proc } = setup();
  assert.equal((await svc.checkout('o1', token('tok_decline'))).status, 'declined');
  assert.equal((await svc.checkout('o1', token())).status, 'paid');
  assert.equal(proc.charges.length, 1);
});

test('a retry uses the amount it was first sent with, even if the price changed', async () => {
  const { svc, proc, db } = setup({ processor: { loseResponse: 1 } });
  const t = token();
  await svc.checkout('o1', t);
  db.prepare("UPDATE orders SET amount_cents = 2499 WHERE id = 'o1'").run();
  proc.loseResponse = 0;
  assert.equal((await svc.checkout('o1', t)).status, 'paid'); // no idempotency_key_reused error
  assert.deepEqual(proc.charges.map((c) => c.amount), [1999]);
});

test('two new cards racing after an unknown attempt: reconcile never charges the loser', async () => {
  // Card A was declined but the reply was lost, so A is 'unknown' and holds the order.
  // The customer then submits cards B and C at once. Both wait while A is resolved
  // (declined), then both try to claim the order. Only one may win, and the loser
  // must leave no attempt behind for reconcile() to send later.
  const { svc, proc } = setup({ processor: { loseResponse: 1 } });
  assert.equal((await svc.checkout('o1', token('tok_decline'))).status, 'processing');
  proc.loseResponse = 0;
  const results = await Promise.all([svc.checkout('o1', token()), svc.checkout('o1', token())]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['paid', 'processing']);
  await svc.reconcile();
  assert.equal(proc.charges.length, 1);
});

test('the client cannot choose the amount', async () => {
  const { svc } = setup();
  assert.equal(svc.checkout.length, 2, 'checkout(orderId, token): there is no amount parameter');
});
