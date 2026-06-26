/// <reference types="jest" />
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/all-exceptions.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { CreatePaymentDto } from '../src/payments/dto/create-payment.dto';
import {
  CreatePaymentInput,
  PaymentProcessor,
  RefundPaymentInput,
} from '../src/processors/payment-processor';
import {
  AdyenProcessor,
  ProcessorError,
} from '../src/processors/adyen.processor';
import { StripeProcessor } from '../src/processors/stripe.processor';

/**
 * E2E suite against a real Nest app + a real SQLite test database
 * (prisma/test.db). Tables are truncated before each test. The processor is a
 * mutable double so failure injection and call-counting are possible. The test
 * DB schema is created automatically by the Jest globalSetup.
 */
process.env.DATABASE_URL = 'file:./test.db';

/** Webhook body shape (snake_case) used by the `webhook` helper. */
type WebhookBody = {
  event_id: string;
  processor_payment_id: string;
  event_type: string;
  success: boolean;
  reference?: string;
};

/** Mutable processor double with deterministic, unique processor ids. */
/** Mutable processor double with deterministic, unique processor ids. */
class TestProcessor implements PaymentProcessor {
  readonly name: string;
  failCreate = false;
  failRefund = false;
  readonly createCalls: CreatePaymentInput[] = [];
  readonly refundCalls: RefundPaymentInput[] = [];
  private counter = 0;

  constructor(name: string, private readonly prefix: string) {
    this.name = name;
  }

  async createPayment(input: CreatePaymentInput) {
    this.createCalls.push(input);
    if (this.failCreate) throw new ProcessorError('create', 'test fail');
    return { processorPaymentId: `${this.prefix}_${++this.counter}`, authorised: true };
  }

  async refundPayment(input: RefundPaymentInput) {
    this.refundCalls.push(input);
    if (this.failRefund) throw new ProcessorError('refund', 'test fail');
    return { processorRefundId: `rfd_${++this.counter}` };
  }
}

describe('Payments integration (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const adyen = new TestProcessor('adyen', 'proc');
  const stripe = new TestProcessor('stripe', 'pi');

  const validCreate = {
    merchant_id: 'merchant_123',
    amount: 5000,
    currency: 'USD',
    reference: 'order_1',
    idempotency_key: 'idem_1',
  };

  const createPayment = (overrides: Partial<CreatePaymentDto> = {}) =>
    request(app.getHttpServer())
      .post('/payments')
      .send({ ...validCreate, ...overrides });

  const webhook = (
    overrides: Partial<WebhookBody>,
    processorName: string = 'adyen',
  ) =>
    request(app.getHttpServer())
      .post(`/webhooks/${processorName}`)
      .send({
        event_id: 'evt_' + Math.random().toString(36).slice(2),
        event_type: 'AUTHORISATION',
        success: true,
        ...overrides,
      });

  /** Look up a stored processor event by its (processorName, eventId). */
  const findEvent = (eventId: string, processorName = 'adyen') =>
    prisma.processorEvent.findUnique({
      where: {
        processorName_eventId: { processorName, eventId },
      },
    });

  const resetDb = async () =>
    prisma.$transaction([
      prisma.processorEvent.deleteMany(),
      prisma.refund.deleteMany(),
      prisma.idempotencyRecord.deleteMany(),
      prisma.payment.deleteMany(),
    ]);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AdyenProcessor)
      .useValue(adyen)
      .overrideProvider(StripeProcessor)
      .useValue(stripe)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    for (const p of [adyen, stripe]) {
      p.failCreate = false;
      p.failRefund = false;
      p.createCalls.length = 0;
      p.refundCalls.length = 0;
    }
    await resetDb();
  });

  afterAll(async () => {
    await app.close();
  });

  // ----- Create + idempotency ---------------------------------------------

  it('creates a payment, calls the processor once, stores the processor ref', async () => {
    const res = await createPayment().expect(201);

    expect(res.body).toMatchObject({
      merchant_id: 'merchant_123',
      amount: 5000,
      currency: 'USD',
      reference: 'order_1',
      status: 'authorized',
      processor_name: 'adyen',
    });
    expect(res.body.processor_payment_id).toMatch(/^proc_\d+$/);
    expect(res.body.refunded_amount).toBe(0);
    expect(adyen.createCalls).toHaveLength(1);

    const stored = await prisma.payment.findUnique({ where: { id: res.body.id } });
    expect(stored?.status).toBe('authorized');
    expect(stored?.processorPaymentId).toBe(res.body.processor_payment_id);
  });

  it('deduplicates create on (merchantId, idempotencyKey) without re-calling the processor', async () => {
    const first = await createPayment().expect(201);
    const second = await createPayment().expect(201);

    expect(second.body.id).toBe(first.body.id);
    expect(adyen.createCalls).toHaveLength(1); // not double-processed
  });

  it('returns the original payment for a reused key, even with a different body', async () => {
    const first = await createPayment().expect(201);
    const second = await createPayment({ amount: 9999 }).expect(201);
    expect(second.body.id).toBe(first.body.id); // key wins; body ignored
  });

  it('records a processor create failure as terminal failed and replays it', async () => {
    adyen.failCreate = true;
    const first = await createPayment().expect(201);
    expect(first.body.status).toBe('failed');
    expect(adyen.createCalls).toHaveLength(1);

    // Retry with the same key: must NOT re-call the processor.
    adyen.failCreate = false;
    const retry = await createPayment().expect(201);
    expect(retry.body.status).toBe('failed');
    expect(retry.body.id).toBe(first.body.id);
    expect(adyen.createCalls).toHaveLength(1);
  });

  // ----- Routing (second processor) ----------------------------------------

  it('routes new payments by merchant (merchant_stripe -> stripe, others -> adyen)', async () => {
    const adyenPay = await createPayment().expect(201); // merchant_123 -> adyen
    const stripePay = await createPayment({
      merchant_id: 'merchant_stripe',
      reference: 'order_stripe',
      idempotency_key: 'idem_stripe',
    }).expect(201);

    expect(adyenPay.body.processor_name).toBe('adyen');
    expect(adyenPay.body.processor_payment_id).toMatch(/^proc_\d+$/);
    expect(stripePay.body.processor_name).toBe('stripe');
    expect(stripePay.body.processor_payment_id).toMatch(/^pi_\d+$/);
    expect(adyen.createCalls).toHaveLength(1);
    expect(stripe.createCalls).toHaveLength(1);
  });

  it('refunds via the SAME processor that created the payment', async () => {
    // Create on stripe (merchant_stripe) and capture it via a stripe webhook.
    const created = await createPayment({
      merchant_id: 'merchant_stripe',
      reference: 'order_stripe',
      idempotency_key: 'idem_stripe_ref',
    }).expect(201);
    const procId = created.body.processor_payment_id;
    await webhook(
      {
        event_id: 'evt_stripe_cap',
        processor_payment_id: procId,
        event_type: 'CAPTURE',
        success: true,
      },
      'stripe',
    ).expect(200);

    // Refund: must reach the stripe processor, not adyen.
    await request(app.getHttpServer())
      .post(`/payments/${created.body.id}/refunds`)
      .send({})
      .expect(201);

    expect(stripe.refundCalls).toHaveLength(1);
    expect(adyen.refundCalls).toHaveLength(0);
  });

  it('matches a webhook only against the payment\'s own processor', async () => {
    // A stripe payment...
    const created = await createPayment({
      merchant_id: 'merchant_stripe',
      reference: 'order_stripe',
      idempotency_key: 'idem_stripe_wh',
    }).expect(201);
    const procId = created.body.processor_payment_id;

    // ...is NOT touched by an adyen webhook carrying the same processor_payment_id
    // (the composite key (processorName, processorPaymentId) prevents the mismatch).
    await webhook(
      {
        event_id: 'evt_cross_processor',
        processor_payment_id: procId,
        event_type: 'CAPTURE',
        success: true,
      },
      'adyen',
    ).expect(200);

    const evt = await findEvent('evt_cross_processor', 'adyen');
    expect(evt?.applied).toBe(false);
    expect(evt?.invalidReason).toBe('payment_not_found');

    const after = await prisma.payment.findUnique({ where: { id: created.body.id } });
    expect(after?.status).toBe('authorized'); // unchanged
  });

  // ----- Webhook handling ---------------------------------------------------

  it('marks a seeded created payment authorized/failed from webhooks', async () => {
    // Seed a payment still in `created` (the create endpoint would normally
    // advance it synchronously; we bypass it to test the webhook path directly).
    const seeded = await prisma.payment.create({
      data: {
        merchantId: 'merchant_123',
        amount: 5000,
        currency: 'USD',
        reference: 'order_seed',
        status: 'created',
        processorName: 'adyen',
        processorPaymentId: 'proc_seeded',
      },
    });

    await webhook({
      event_id: 'evt_auth_ok',
      processor_payment_id: 'proc_seeded',
      event_type: 'AUTHORISATION',
      success: true,
    }).expect(200);

    const after = await prisma.payment.findUnique({ where: { id: seeded.id } });
    expect(after?.status).toBe('authorized');
  });

  it('deduplicates webhook events by event_id (no double state change)', async () => {
    const created = await createPayment().expect(201);
    const pid = created.body.processor_payment_id;

    const payload = {
      event_id: 'evt_capture_1',
      processor_payment_id: pid,
      event_type: 'CAPTURE',
      success: true,
    };

    await webhook(payload).expect(200);
    await webhook(payload).expect(200); // exact duplicate

    const after = await prisma.payment.findUnique({ where: { id: created.body.id } });
    expect(after?.status).toBe('captured');

    // Only one event row was stored.
    const events = await prisma.processorEvent.findMany({
      where: { processorPaymentId: pid },
    });
    expect(events).toHaveLength(1);
  });

  it('treats a same-state AUTHORISATION webhook as idempotent (not invalid)', async () => {
    const created = await createPayment().expect(201); // already authorized
    const res = await webhook({
      event_id: 'evt_auth_dup',
      processor_payment_id: created.body.processor_payment_id,
      event_type: 'AUTHORISATION',
      success: true,
    }).expect(200);

    expect(res.body.ok).toBe(true);
    const evt = await findEvent('evt_auth_dup');
    expect(evt?.applied).toBe(true);
    expect(evt?.invalidReason).toBe('already_in_target_state');
  });

  it('flags an illegal transition and leaves the payment untouched', async () => {
    const created = await createPayment().expect(201); // authorized
    await webhook({
      event_id: 'evt_auth_fail_late',
      processor_payment_id: created.body.processor_payment_id,
      event_type: 'AUTHORISATION',
      success: false, // authorized -> failed is illegal
    }).expect(200);

    const after = await prisma.payment.findUnique({ where: { id: created.body.id } });
    expect(after?.status).toBe('authorized'); // unchanged

    const evt = await findEvent('evt_auth_fail_late');
    expect(evt?.applied).toBe(false);
    expect(evt?.invalidReason).toContain('illegal_transition');
  });

  it('flags an event for an unknown payment (200, stored, not applied)', async () => {
    const res = await webhook({
      event_id: 'evt_unknown_payment',
      processor_payment_id: 'does_not_exist',
      event_type: 'AUTHORISATION',
      success: true,
    }).expect(200);
    expect(res.body.ok).toBe(true);

    const evt = await findEvent('evt_unknown_payment');
    expect(evt?.applied).toBe(false);
    expect(evt?.invalidReason).toBe('payment_not_found');
  });

  it('flags an unsupported event type on a known payment (200, not applied)', async () => {
    const created = await createPayment().expect(201);
    await webhook({
      event_id: 'evt_chargeback',
      processor_payment_id: created.body.processor_payment_id,
      event_type: 'CHARGEBACK',
      success: true,
    }).expect(200);

    const evt = await findEvent('evt_chargeback');
    expect(evt?.applied).toBe(false);
    expect(evt?.invalidReason).toBe('unsupported_event_type:CHARGEBACK');
  });

  // ----- Refunds ------------------------------------------------------------

  const capture = async (paymentId: string, processorPaymentId: string) => {
    await webhook({
      event_id: 'evt_cap_' + paymentId,
      processor_payment_id: processorPaymentId,
      event_type: 'CAPTURE',
      success: true,
    });
  };

  it('rejects a refund when the payment is not captured (422)', async () => {
    const created = await createPayment().expect(201); // authorized, not captured
    const res = await request(app.getHttpServer())
      .post(`/payments/${created.body.id}/refunds`)
      .send({})
      .expect(422);
    expect(res.body.error).toBe('refund_not_possible');
  });

  it('enforces one refund in flight at a time (422 on the second)', async () => {
    const created = await createPayment().expect(201);
    await capture(created.body.id, created.body.processor_payment_id);

    await request(app.getHttpServer())
      .post(`/payments/${created.body.id}/refunds`)
      .send({})
      .expect(201); // -> refund_pending

    const second = await request(app.getHttpServer())
      .post(`/payments/${created.body.id}/refunds`)
      .send({})
      .expect(422);
    expect(second.body.error).toBe('refund_not_possible');
  });

  it('supports two partial refunds reaching the final refunded state', async () => {
    const created = await createPayment().expect(201);
    const pid = created.body.processor_payment_id;
    const id = created.body.id;
    await capture(id, pid);

    // First partial refund of 2000.
    const r1 = await request(app.getHttpServer())
      .post(`/payments/${id}/refunds`)
      .send({ amount: 2000 })
      .expect(201);
    expect(r1.body.status).toBe('refund_pending');

    // REFUND webhook completes it -> back to captured, refundedAmount = 2000.
    await webhook({
      event_id: 'evt_refund_1',
      processor_payment_id: pid,
      event_type: 'REFUND',
      success: true,
    }).expect(200);
    const after1 = await prisma.payment.findUnique({ where: { id } });
    expect(after1?.status).toBe('captured');
    expect(after1?.refundedAmount).toBe(2000);

    // Second refund of the remaining 3000 -> fully refunded.
    await request(app.getHttpServer())
      .post(`/payments/${id}/refunds`)
      .send({ amount: 3000 })
      .expect(201);
    await webhook({
      event_id: 'evt_refund_2',
      processor_payment_id: pid,
      event_type: 'REFUND',
      success: true,
    }).expect(200);

    const after2 = await prisma.payment.findUnique({ where: { id } });
    expect(after2?.status).toBe('refunded');
    expect(after2?.refundedAmount).toBe(5000);
  });

  it('rolls back to captured when the processor refund call fails', async () => {
    const created = await createPayment().expect(201);
    const id = created.body.id;
    await capture(id, created.body.processor_payment_id);

    adyen.failRefund = true;
    const res = await request(app.getHttpServer())
      .post(`/payments/${id}/refunds`)
      .send({})
      .expect(201); // service still returns 201 with rolled-back state
    expect(res.body.status).toBe('captured');

    const refunds = await prisma.refund.findMany({ where: { paymentId: id } });
    expect(refunds[0].status).toBe('failed');
  });

  // ----- Listing ------------------------------------------------------------

  it('lists all payments for a merchant with the required fields', async () => {
    await createPayment({ reference: 'o1', idempotency_key: 'k1' }).expect(201);
    await createPayment({ reference: 'o2', idempotency_key: 'k2' }).expect(201);

    const res = await request(app.getHttpServer())
      .get('/merchants/merchant_123/payments')
      .expect(200);

    expect(res.body).toHaveLength(2);
    for (const p of res.body) {
      expect(p).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          merchant_id: 'merchant_123',
          amount: expect.any(Number),
          currency: 'USD',
          reference: expect.any(String),
          status: expect.any(String),
          processor_name: 'adyen',
          processor_payment_id: expect.any(String),
          refunded_amount: expect.any(Number),
          created_at: expect.any(String),
          updated_at: expect.any(String),
        }),
      );
    }
  });

  it('returns an empty list for an unknown merchant', async () => {
    const res = await request(app.getHttpServer())
      .get('/merchants/nope/payments')
      .expect(200);
    expect(res.body).toEqual([]);
  });

  // ----- Event history (audit log) -----------------------------------------

  it('returns the event history for a payment in chronological order', async () => {
    const created = await createPayment().expect(201); // authorized
    const pid = created.body.processor_payment_id;

    // Drive the payment through capture, then a duplicate, then an invalid event.
    await webhook({
      event_id: 'evt_cap_ok',
      processor_payment_id: pid,
      event_type: 'CAPTURE',
      success: true,
    }).expect(200);
    await webhook({
      event_id: 'evt_cap_ok', // exact duplicate: deduped, not stored twice
      processor_payment_id: pid,
      event_type: 'CAPTURE',
      success: true,
    }).expect(200);
    await webhook({
      event_id: 'evt_auth_fail_late',
      processor_payment_id: pid,
      event_type: 'AUTHORISATION',
      success: false, // captured -> failed is illegal
    }).expect(200);

    const res = await request(app.getHttpServer())
      .get(`/payments/${created.body.id}/events`)
      .expect(200);

    // Two stored events (the duplicate was deduped), oldest first.
    expect(res.body).toHaveLength(2);
    const [first, second] = res.body;
    expect(first.event_id).toBe('evt_cap_ok');
    expect(first.applied).toBe(true);
    expect(first.invalid_reason).toBeNull();
    expect(second.event_id).toBe('evt_auth_fail_late');
    expect(second.applied).toBe(false);
    expect(second.invalid_reason).toContain('illegal_transition');

    // Each event carries its full payload + audit fields.
    for (const evt of res.body) {
      expect(evt).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          processor_name: 'adyen',
          processor_payment_id: pid,
          event_type: expect.any(String),
          success: expect.any(Boolean),
          applied: expect.any(Boolean),
          created_at: expect.any(String),
          raw_payload: expect.objectContaining({ event_id: evt.event_id }),
        }),
      );
    }
  });

  it('returns 404 when requesting events for an unknown payment', async () => {
    const res = await request(app.getHttpServer())
      .get('/payments/does_not_exist/events')
      .expect(404);
    expect(res.body.error).toBe('not_found');
  });

  it('returns an empty event history for a payment with no events', async () => {
    const created = await createPayment().expect(201);
    const res = await request(app.getHttpServer())
      .get(`/payments/${created.body.id}/events`)
      .expect(200);
    expect(res.body).toEqual([]);
  });

  // ----- Validation ---------------------------------------------------------

  it('rejects an invalid create body (400 validation_error)', async () => {
    const res = await request(app.getHttpServer())
      .post('/payments')
      .send({ merchant_id: 'm', amount: -5, currency: 'us', reference: 'r', idempotency_key: 'k' })
      .expect(400);
    expect(res.body.error).toBe('validation_error');
  });
});
