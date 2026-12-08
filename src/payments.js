// Checkout that never charges a card twice, whatever fails and whoever retries.
//
// Three rules carry the whole design:
//
// 1. ONE KEY PER ATTEMPT, sent to the processor as its idempotency key.
//    key = sha256(orderId | single-use card token). A double click or a network
//    retry sends the same token, gets the same key, and the processor returns
//    the original charge instead of making a new one. The client does not have
//    to remember anything for this to work.
//
// 2. A TIMEOUT IS "UNKNOWN", NEVER "FAILED".
//    If the reply is lost, the card may or may not have been charged. The
//    attempt is marked unknown and is resolved by sending the SAME key again,
//    which is always safe.
//
// 3. ONE OPEN ATTEMPT PER ORDER.
//    The dangerous retry is a NEW card token: "Payment error, please try again"
//    after a timeout that actually charged. A new token means a new key, and the
//    processor would happily charge again. So an order is held by its open
//    attempt, and a new attempt first resolves the old one. Only a definite
//    decline frees the order for another card.
//
// Also: the amount always comes from the server's price, never from the client,
// and a retried attempt reuses the amount it was first sent with.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ProcessorError } from './fake-processor.js';

export const attemptKey = (orderId, token) =>
  createHash('sha256').update(`${orderId}|${token}`).digest('hex').slice(0, 40);

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'usd',
      status TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'paid')),
      charge_id TEXT,
      open_attempt TEXT              -- key of the attempt that holds this order, if any
    );
    CREATE TABLE IF NOT EXISTS attempts (
      key TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id),
      source TEXT NOT NULL,          -- the processor's single-use card token (not card data)
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'unknown', 'succeeded', 'declined')),
      charge_id TEXT,
      error TEXT,
      sends INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

const TRANSIENT = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN']);

export function createPaymentService({ db, processor, hooks = {} }) {
  const q = {
    order: db.prepare('SELECT * FROM orders WHERE id = ?'),
    attempt: db.prepare('SELECT * FROM attempts WHERE key = ?'),
    insertAttempt: db.prepare(`INSERT OR IGNORE INTO attempts (key, order_id, source, amount_cents, currency, status)
                               VALUES (?, ?, ?, ?, ?, 'pending')`),
    // Take the order for this attempt, only if it is unpaid and nobody else holds it.
    claim: db.prepare(`UPDATE orders SET open_attempt = ?
                       WHERE id = ? AND status = 'unpaid' AND (open_attempt IS NULL OR open_attempt = ?)`),
    markSent: db.prepare('UPDATE attempts SET sends = sends + 1 WHERE key = ?'),
    succeed: db.prepare(`UPDATE attempts SET status = 'succeeded', charge_id = ?, error = NULL WHERE key = ?`),
    payOrder: db.prepare(`UPDATE orders SET status = 'paid', charge_id = ?, open_attempt = NULL
                          WHERE id = ? AND open_attempt = ?`),
    decline: db.prepare(`UPDATE attempts SET status = 'declined', error = ? WHERE key = ?`),
    release: db.prepare('UPDATE orders SET open_attempt = NULL WHERE id = ? AND open_attempt = ?'),
    unknown: db.prepare(`UPDATE attempts SET status = 'unknown', error = ? WHERE key = ? AND status IN ('pending', 'unknown')`),
    unresolved: db.prepare(`SELECT key FROM attempts WHERE status IN ('pending', 'unknown')`),
  };

  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } };

  /** Send (or re-send) one attempt with its own key and its original amount. */
  async function send(key) {
    const a = q.attempt.get(key);
    if (a.status === 'succeeded') return { status: 'paid', chargeId: a.charge_id };
    if (a.status === 'declined') return { status: 'declined', reason: a.error };
    q.markSent.run(key);
    try {
      const charge = await processor.charge(
        { amount: a.amount_cents, currency: a.currency, source: a.source, metadata: { orderId: a.order_id } },
        { idempotencyKey: key },
      );
      hooks.afterCharge?.(key); // tests use this to simulate a crash right here
      tx(() => {
        q.succeed.run(charge.id, key);
        q.payOrder.run(charge.id, a.order_id, key);
      });
      return { status: 'paid', chargeId: charge.id };
    } catch (err) {
      if (err instanceof ProcessorError && err.status === 402) {
        tx(() => { q.decline.run(err.code, key); q.release.run(a.order_id, key); });
        return { status: 'declined', reason: err.code };
      }
      if (err instanceof ProcessorError && err.code === 'token_already_used') {
        // Same token, same key: our earlier send went through. Only possible if the
        // processor forgot the key; treat as unknown and leave it for reconciliation.
        q.unknown.run(err.code, key);
        return { status: 'processing' };
      }
      if (TRANSIENT.has(err.code)) {
        q.unknown.run(err.code || err.message, key);
        return { status: 'processing' };
      }
      throw err; // a bug, not a payment outcome: let it surface
    }
  }

  /**
   * Pay for an order with a single-use card token from the processor's card form.
   * Returns { status: 'paid' | 'declined' | 'processing', ... }. 'processing' means
   * "outcome not known yet": call again (same or new token) or wait for reconcile().
   */
  async function checkout(orderId, token) {
    const order = q.order.get(orderId);
    if (!order) throw new Error(`No order ${orderId}`);
    if (order.status === 'paid') return { status: 'paid', chargeId: order.charge_id, alreadyPaid: true };

    const key = attemptKey(orderId, token);

    // Another attempt holds the order (e.g. the customer re-typed their card after a
    // timeout). Find out what really happened to it before touching the new card.
    if (order.open_attempt && order.open_attempt !== key) {
      const previous = await send(order.open_attempt);
      if (previous.status !== 'declined') return previous; // paid, or still unknown
    }

    // Claim first, record second, in one transaction. An attempt row exists only if
    // it holds the order, so reconcile() can never send a card that lost the race.
    let claimed = false;
    tx(() => {
      claimed = q.claim.run(key, orderId, key).changes === 1;
      if (claimed) q.insertAttempt.run(key, orderId, token, order.amount_cents, order.currency);
    });
    if (!claimed) {
      const now = q.order.get(orderId);
      if (now.status === 'paid') return { status: 'paid', chargeId: now.charge_id, alreadyPaid: true };
      return { status: 'processing' }; // a concurrent request with another card got there first
    }
    return send(key);
  }

  /** Resolve every attempt whose outcome is unknown. Run on a timer in production. */
  async function reconcile() {
    const results = [];
    for (const { key } of q.unresolved.all()) results.push(await send(key));
    return results;
  }

  return { checkout, reconcile };
}
