# Payment Processor Integration

A small payment-processor integration service (NestJS + Prisma + SQLite) that
simulates integrating with a provider like Adyen or Stripe. It models payment
state, idempotency, refund handling, webhook ingestion with deduplication and a
swappable processor abstraction.

The processor adapters are **mocked** (no real HTTP, no merchant account), so
the service runs end-to-end out of the box.

## 1. How do we run the project?

Requirements: Node 20+ and npm.

```bash
npm install     # installs deps (and generates the Prisma client via postinstall)
npm start       # serves the API on http://localhost:3000 (auto-creates the SQLite DB)
```

`npm start` runs `prisma db push` first, so the schema is created on every
launch, no separate setup step. Use `npm run start:dev` for watch mode.

**Verify it works**:

- `npm run verify`: builds, type-checks and runs the full suite (unit + e2e), which exercises the whole lifecycle end to end.
- `npm run smoke`: boots the app and prints the actual JSON for a guided create, webhook, refund and audit-trail flow.
- Manual curl: see the quickstart below.

Run the tests directly (both self-contained): `npm test` (unit) and
`npm run test:e2e` (e2e; spins up its own throwaway `test.db` via a Jest
globalSetup). `DATABASE_URL` defaults to `file:./dev.db` (`.env`).

## 2. What endpoints should we call?

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/payments` | Create + authorize a payment (idempotent) |
| `POST` | `/payments/:paymentId/refunds` | Refund a captured payment (partial supported) |
| `POST` | `/webhooks/:processorName` | Receive a processor event (per-processor URL) |
| `GET`  | `/merchants/:merchantId/payments` | List payments for a merchant |
| `GET`  | `/payments/:paymentId/events` | Audit log: every processor event for a payment |

### Try it end-to-end

With the server running (`npm start`), paste this block. It creates a payment, captures it via a webhook and reads the audit trail.

```bash
BASE=http://localhost:3000

# 1) create a payment and capture its ids from the response
PAY=$(curl -s -X POST $BASE/payments -H 'Content-Type: application/json' -d '{
  "merchant_id": "merchant_123",
  "amount": 5000,
  "currency": "USD",
  "reference": "order_1",
  "idempotency_key": "demo_1"
}')
PAYID=$(echo "$PAY" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
PROC=$(echo "$PAY" | python3 -c 'import sys,json;print(json.load(sys.stdin)["processor_payment_id"])')
echo "created: payment_id=$PAYID  processor_payment_id=$PROC"

# 2) capture it (send an Adyen webhook event to the adyen inbox)
curl -s -X POST $BASE/webhooks/adyen -H 'Content-Type: application/json' -d "{
  \"event_id\": \"evt_1\",
  \"processor_payment_id\": \"$PROC\",
  \"event_type\": \"CAPTURE\",
  \"success\": true
}"

# 3) inspect the lifecycle: audit trail + merchant listing
curl -s $BASE/payments/$PAYID/events
curl -s $BASE/merchants/merchant_123/payments
```

### Request & response shapes

`amount` is integer **minor units** (cents); `currency` is ISO 4217
(uppercase, 3 letters). All request and response bodies are snake_case.

**Create**: `POST /payments`
```json
// request
{ "merchant_id": "merchant_123", "amount": 5000, "currency": "USD",
  "reference": "order_1", "idempotency_key": "idem_1" }
// 201 response
{ "id": "...", "merchant_id": "merchant_123", "amount": 5000, "currency": "USD",
  "reference": "order_1", "status": "authorized", "processor_name": "adyen",
  "processor_payment_id": "order_1__<uuid>", "refunded_amount": 0,
  "created_at": "...", "updated_at": "..." }
```
`status` is `authorized` synchronously (or `failed` if the processor rejects it).

**Refund**: `POST /payments/:paymentId/refunds` (`amount` optional -> remaining; `idempotency_key` optional) -> `refund_pending`, finalised to `captured` (partial) or `refunded` (full) by a later REFUND webhook.

**Webhook**: `POST /webhooks/:processorName` with body `{ event_id, processor_payment_id, event_type, success }`; always returns `200 { ok: true }`, and invalid events are stored with an `invalid_reason`.

**Event history**: `GET /payments/:paymentId/events` -> linked events oldest-first with `applied` + `invalid_reason`; `404` if the payment doesn't exist.

## 3. How does idempotency work?

Every create (and optionally every refund) is keyed by
`(merchantId, idempotencyKey)`, stored in a dedicated `IdempotencyRecord` table
with a unique constraint on that pair; this is the source of truth for "have we
seen this request?", kept separate from the payment lifecycle.

**Create flow:**

1. Look up the key. If a record exists:
  - **completed** -> return the live payment (no processor re-call).
  - **in_progress** -> `409 idempotency_inflight` (another request is mid-flight).
2. Otherwise, in one transaction, insert an `IdempotencyRecord(in_progress)` and a `Payment(created)`.
3. Call the processor **outside** any transaction.
4. In a second transaction, set the payment to `authorized`/`failed` with the `processorPaymentId`, and mark the idempotency record `completed`.

**Client timeout + retry.** Because the payment and idempotency row are written
before the processor call and the row survives the call, a retry with the same
key finds the `completed` record and returns the original result; the processor
is never called twice.

**Processor failure.** A processor failure is recorded as a terminal local
`failed` state and the idempotency record is marked `completed`, so a retry with
the *same* key **replays the failed result** rather than re-calling the processor
(the merchant must use a new key to retry).

**Refund idempotency.** The refund endpoint accepts an optional `idempotencyKey`
that reuses the same table (with `kind = "refund"`), so a double-click can't
trigger two processor refund calls.

## 4. How does webhook deduplication work?

Each event is stored exactly once in `ProcessorEvent`, with a unique constraint
on `(processorName, eventId)`. The event insert and the payment state change
happen in **one transaction**, so we can never persist an event without also
persisting its effect (or an `invalidReason`).

A duplicate event causes the insert to fail with `P2002` (unique violation),
which aborts the transaction; we catch that and return `200 { ok: true }`; the
event has already been (or is being) processed. This eliminates the "stored but
never applied" gap that a two-step insert-then-apply would create.

The endpoint **always returns `200`** for any well-shaped event, even invalid
ones, so the processor stops retrying.

## 5. How do you handle invalid or out-of-order events?

The handler consults an allow-listed transition table:

```
created        -> authorized | failed
authorized     -> captured
captured       -> refund_pending | refunded
refund_pending -> captured | refunded
```

- **Unknown event type** (e.g. `CHARGEBACK`) -> stored with
  `applied=false`, `invalidReason="unsupported_event_type:..."`.
- **Event for an unknown payment** -> stored, `applied=false`,
  `invalidReason="payment_not_found"`.
- **Illegal different-state transition** (e.g. a late `AUTHORISATION success=false`
  arriving on an already-`authorized` payment) -> stored, `applied=false`,
  `invalidReason="illegal_transition:authorized->failed"`. The payment is
  **not** mutated.
- **Same-state event** (e.g. a confirmatory `AUTHORISATION` on an already-
  `authorized` payment) -> idempotent success: `applied=true`,
  `invalidReason="already_in_target_state"`.
- **Concurrent state change** (another transaction moved the payment between our
  read and our guarded `updateMany`) -> flagged `concurrent_state_change` for
  reconciliation rather than guessing.

All state mutations use a guarded `updateMany({ where: { id, status: <expected> } })`
and assert `count === 1`, so two overlapping events can't both apply.

Every event (applied or not) is retained with its raw payload, which doubles as
an audit/event history (query `ProcessorEvent` by `paymentId`).

### REFUND events and partial refunds

`REFUND success` is handled specially because the webhook payload carries no
amount. The service completes the single pending `Refund` row (one refund may be
in flight at a time per payment), adds its amount to `payment.refundedAmount`,
and either returns the payment to `captured` (partial: more refunds allowed) or
advances it to `refunded` (fully refunded).

## 6. Where would the real Adyen API call live?

In `src/processors/adyen.processor.ts`, inside `AdyenProcessor.createPayment`
and `refundPayment`. Those methods are currently mocked (they return synthetic
references and make no HTTP), so a production build replaces their bodies with
real calls (e.g. `POST https://checkout-test.adyen.com/v68/payments`) using the
Adyen SDK or `fetch` and credentials from config/secrets. The class is already
registered in `ProcessorsModule` and the `ProcessorRegistry`, so **no other file
in the codebase changes**.

Webhook authenticity would be verified in `WebhooksController` against the
`hmacsignature` header (Adyen HMAC, constant-time comparison); a clearly marked
hook is already there. The controller trusts the body for now since there's no
shared secret.

## 7. How would you add Stripe as a second processor?

A second processor (`StripeProcessor`, mocked) and the routing between
processors are **already implemented**, to prove the abstraction earns its keep:

- `ProcessorRegistry.selectFor({ merchantId })` picks the processor for a new payment. Routing is merchant-based with a default fallback: `merchant_stripe` -> `stripe`, everyone else -> `adyen` (see `processor-registry.ts`).
- The refund path binds to the **same processor that created the payment** via `ProcessorRegistry.get(payment.processorName)`, so it never routes a refund to the wrong processor.
- Webhooks are processor-scoped: each processor has its own inbound URL (`POST /webhooks/adyen`, `POST /webhooks/stripe`), events are keyed by `(processorName, eventId)` and payments by `(processorName, processorPaymentId)`, so a Stripe event can never match an Adyen payment.

To swap the **mock** Stripe adapter for the **real** Stripe API you'd only:

1. Replace the body of `StripeProcessor` (or add `stripe.processor.ts`) with real `fetch`/SDK calls to `https://api.stripe.com/v1/charges`/`/v1/refunds`.
2. Add a thin normaliser mapping Stripe's event shape into our `ProcessorWebhookDto` (Stripe events look different from Adyen's; the mocked adapter shares our shape for simplicity).

No service/state-machine/webhook-dedup changes are needed; the multi-processor
plumbing is already exercised by the test suite.

## 8. What would you improve to make this production-ready?

- **Database.** Postgres + row-level/advisory locks; Prisma migrations over `db push`.
- **Crash recovery.** A reconciliation worker that reaps stale `in_progress` idempotency rows by querying the processor's status endpoint.
- **Webhooks.** HMAC verification; an idempotent inbox with retries; handle the create/webhook race.
- **Processor calls.** Retry with backoff + jitter (retriable vs terminal); an outbox for durable calls; timeouts.
- **Observability.** Structured logs, metrics, tracing; alert on `applied=false` event volume.
- **API.** Pagination + filtering; rate limiting; per-merchant auth; a versioned API.
- **Money.** A Money value object; currency validation; minor-unit conversion at the edges.
- **Refunds.** Concurrent refunds once the webhook carries a refund id/amount; per-refund state machine; reconciliation.
- **Ops.** Docker, CI, health/readiness probes, graceful shutdown, secret management, backups.

## Assumptions & tradeoffs

- **Replay returns the live payment**, not a frozen snapshot of the original
  response (the payment may have advanced via webhook between the two requests).
- **Refunds use persist-then-call** (opposite of create) so a REFUND webhook
  always finds a pending `Refund` row to complete; this makes partial-refund
  accounting correct without the webhook needing an amount.
- **`rawPayload` is a JSON string** because the Prisma SQLite connector doesn't
  support the `Json` type.
- **One refund in flight at a time** per payment, enforced because the Adyen
  webhook sample has no per-refund identifier/amount.
