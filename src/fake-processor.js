// A fake card processor that behaves like real ones do, including the ugly parts.
//
// Modelled on behaviour measured against a real processor's sandbox (and the
// same rules Stripe documents for idempotent requests):
//   - same idempotency key + same body  → the SAME result again, no new charge
//   - same idempotency key + other body → 400 idempotency_key_reused
//   - a card token is single-use        → 400 token_already_used
//   - decline                           → 402 card_declined
//
// And the faults that cause double charges in real systems:
//   - failBefore:   the request never reaches the processor (safe to retry)
//   - loseResponse: the card IS charged, but the reply is lost (timeout).
//                   The caller cannot tell this apart from failBefore.

export class ProcessorError extends Error {
  constructor(status, code) { super(code); this.name = 'ProcessorError'; this.status = status; this.code = code; }
}
export class NetworkError extends Error {
  constructor(code) { super(code); this.name = 'NetworkError'; this.code = code; }
}

/** Small seeded RNG so chaos tests are repeatable. */
export function seededRandom(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

export class FakeProcessor {
  constructor({ failBefore = 0, loseResponse = 0, random = Math.random } = {}) {
    Object.assign(this, { failBefore, loseResponse, random });
    this.charges = [];          // every real charge, i.e. money moved
    this.byKey = new Map();     // idempotencyKey → { fingerprint, promise }
    this.usedTokens = new Set();
  }

  async charge({ amount, currency, source, metadata = {} }, { idempotencyKey } = {}) {
    await new Promise((r) => setTimeout(r, this.random() * 3)); // network latency, lets calls interleave
    if (this.random() < this.failBefore) throw new NetworkError('ECONNRESET');

    const fingerprint = JSON.stringify({ amount, currency, source, metadata });
    let entry = idempotencyKey && this.byKey.get(idempotencyKey);
    if (entry && entry.fingerprint !== fingerprint) throw new ProcessorError(400, 'idempotency_key_reused');
    if (!entry) {
      entry = { fingerprint, promise: this.#doCharge({ amount, currency, source, metadata }) };
      if (idempotencyKey) this.byKey.set(idempotencyKey, entry);
    }
    const outcome = await entry.promise;

    if (this.random() < this.loseResponse) throw new NetworkError('ETIMEDOUT'); // charged, reply lost
    if (outcome.error) throw outcome.error;
    return outcome.charge;
  }

  async #doCharge({ amount, currency, source, metadata }) {
    if (this.usedTokens.has(source)) return { error: new ProcessorError(400, 'token_already_used') };
    this.usedTokens.add(source);
    if (source.startsWith('tok_decline')) return { error: new ProcessorError(402, 'card_declined') };
    const charge = { id: `ch_${this.charges.length + 1}`, amount, currency, source, metadata, status: 'succeeded' };
    this.charges.push(charge);
    return { charge };
  }

  /** Every charge that actually took money for one order. */
  chargesForOrder(orderId) { return this.charges.filter((c) => c.metadata.orderId === orderId); }
}
