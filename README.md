# no-double-charge

[![tests](https://github.com/truthislam/no-double-charge/actions/workflows/test.yml/badge.svg)](https://github.com/truthislam/no-double-charge/actions/workflows/test.yml)

**Skills shown:** Payments API integration · idempotency · fault-injection testing · Node.js · SQLite

A checkout that **never charges a card twice**: not on a double click, not on a timeout, not when the
server crashes mid-payment, and not when the customer re-types their card after an error.

Zero dependencies (Node 22.5+, built-in `node:sqlite`). 14 tests, including a chaos test over 300 orders.

```bash
npm test
#   naive checkout double-charged 96 of 300 orders
#   ✔ chaos seed 1: 300 orders, no order is ever charged twice
```

## Where double charges really come from

Most write-ups stop at "send an idempotency key". That covers the double click. It does not cover the case
that costs real money:

1. The customer pays. The processor charges the card.
2. The reply is lost (timeout, dropped connection, server restart).
3. The page says *"Payment failed, please try again."*
4. The customer types their card again. Card forms issue a **new single-use token**, so this is a **new
   request with a new key**, and the processor charges again.

From the server's side, step 2 looks exactly like "the request never arrived". The code has to treat that
as *unknown*, never as *failed*.

## Three rules

| Rule | What it stops | Code |
|---|---|---|
| **One key per attempt**: `sha256(orderId \| cardToken)`, sent as the processor's idempotency key | Double clicks and network retries. Same token → same key → the processor returns the original charge. The browser doesn't have to store anything. | `attemptKey()` |
| **A timeout is unknown, not failed** | Showing "failed" for a payment that went through. The attempt is resolved later by re-sending the *same* key, which is always safe. | `send()` |
| **One open attempt per order** | The re-typed card. A new card can't start while an earlier attempt's outcome is unknown; the earlier one is resolved first. Only a definite decline frees the order. | `checkout()` |

Plus:

- The **amount comes from the server's price**, never the client. `checkout(orderId, token)` has no amount parameter.
- A retry **reuses the amount it was first sent with**. If the price changes between tries, re-sending the
  same key with a new amount would be rejected by the processor (and would be wrong anyway).
- The order is **claimed and the attempt recorded in one transaction**, so a card that loses a race leaves
  nothing behind for the reconciliation job to charge later.
- `reconcile()` re-sends every unresolved attempt with its own key. Run it on a timer.

## The proof

`test/chaos.test.js` runs 300 orders with the processor failing 20% of requests before they arrive, losing
25% of replies **after** charging, the server crashing 10% of the time between "charged" and "saved", 20% double
clicks, and customers re-typing their card after errors. Then it counts the money moved per order.

| Checkout | Orders charged twice (seed 1) |
|---|---|
| `src/naive.js` (no key, errors shown as "failed") | **96 of 300** |
| `src/payments.js` | **0**, across three seeds |

The naive run is a **control**. A test that can't fail proves nothing, so the same harness has to catch the
naive version. Each safety rule was also removed one at a time to check that the tests notice:

| Removed | Tests that fail |
|---|---|
| Idempotency key | 5 |
| One-open-attempt rule | 5 |
| "Timeout means unknown" (treated as a decline instead) | 6 |
| Claim-then-record in one transaction | 1 (the racing-cards test) |

That last one was missed by the first version of the racing test, which passed even with the bug in place.
The test was rewritten to force the real race window.

## The fake processor

`src/fake-processor.js` behaves the way real card processors do: same key and same body returns the same result;
same key with a different body is rejected; tokens are single-use; there are declines; and there are the two
faults that matter: failing before the request arrives, and **losing the reply after charging**. The idempotency
behaviour was modelled on a real processor's sandbox, measured while building a production checkout.

## Files

- `src/payments.js`: the checkout service (160 lines, about half of them comments).
- `src/fake-processor.js`: the processor double with fault injection and a seeded RNG, so failures are repeatable.
- `src/naive.js`: the version that double-charges, kept as the control.
- `test/`: unit tests for each scenario, plus the chaos test.

## Limits

- One database. The claim and the compare-and-swap rely on SQLite transactions; on Postgres use the same
  statements inside a transaction (or `SELECT ... FOR UPDATE`).
- Refunds, partial captures and webhooks are out of scope.
- `processing` is a real answer the UI must show ("We're confirming your payment"), not an error.

## How this was built

Built with AI, openly. I'm not a programmer by training; the code was written by Claude (Anthropic's AI)
under my direction. The pattern comes from a real checkout I shipped for a client: card payments through a
processor's API with an idempotency key on every charge. This repo is a clean, generic rebuild with no client
code. It adds the "unknown, not failed" and one-open-attempt rules, and the chaos test that proves them.

## License

MIT
