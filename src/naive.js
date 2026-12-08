// The checkout most tutorials show. Kept here ONLY so the tests can prove they
// would catch a double charge: run the same chaos against this and it fails.
//
// What goes wrong: no idempotency key, and any error is shown as "payment failed,
// try again". When the reply was lost after the card was charged, the customer
// re-types their card and is charged a second time.

export function createNaiveService({ db, processor }) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?');
  const pay = db.prepare(`UPDATE orders SET status = 'paid', charge_id = ? WHERE id = ?`);
  return {
    async checkout(orderId, token) {
      const o = order.get(orderId);
      if (o.status === 'paid') return { status: 'paid', chargeId: o.charge_id, alreadyPaid: true };
      try {
        const charge = await processor.charge({ amount: o.amount_cents, currency: o.currency, source: token, metadata: { orderId } });
        pay.run(charge.id, orderId);
        return { status: 'paid', chargeId: charge.id };
      } catch (err) {
        return { status: err.status === 402 ? 'declined' : 'failed' };
      }
    },
    async reconcile() { return []; },
  };
}
