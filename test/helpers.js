import { openDb, createPaymentService } from '../src/payments.js';
import { FakeProcessor } from '../src/fake-processor.js';

let n = 0;
export const token = (prefix = 'tok') => `${prefix}_${++n}`;

export function setup({ orders = { o1: 1999 }, processor = {}, hooks, factory = createPaymentService } = {}) {
  const db = openDb();
  const add = db.prepare('INSERT INTO orders (id, amount_cents) VALUES (?, ?)');
  for (const [id, cents] of Object.entries(orders)) add.run(id, cents);
  const proc = new FakeProcessor(processor);
  const svc = factory({ db, processor: proc, hooks });
  return { db, proc, svc };
}
