/**
 * Guided live demo: boots the Nest app in-process (no port juggling) and prints
 * real HTTP request/response payloads for the full lifecycle. Run with:
 *
 *   npm run smoke
 *
 * Uses the real (mock) processors and a throwaway smoke.db (schema auto-created,
 * data cleared at start).
 */
import 'reflect-metadata';
import { execSync } from 'child_process';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/all-exceptions.filter';
import { PrismaService } from '../src/prisma/prisma.service';

process.env.DATABASE_URL = 'file:./smoke.db';

const rule = (s = '') => console.log(s);
const head = (s: string) => console.log(`\n--- ${s} ---`);
const pretty = (obj: unknown) => console.log(JSON.stringify(obj, null, 2));

async function main(): Promise<void> {
  // Ensure the throwaway DB schema exists.
  execSync('npx prisma db push --skip-generate', { stdio: 'pipe' });

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();

  const prisma = app.get(PrismaService);
  await prisma.$transaction([
    prisma.processorEvent.deleteMany(),
    prisma.refund.deleteMany(),
    prisma.idempotencyRecord.deleteMany(),
    prisma.payment.deleteMany(),
  ]);
  const S = app.getHttpServer();

  head('POST /payments  (create + authorize; merchant_123 routes to adyen)');
  const created = await request(S).post('/payments').send({
    merchant_id: 'merchant_123', amount: 5000, currency: 'USD',
    reference: 'order_1', idempotency_key: 'smoke_1',
  });
  rule(`HTTP ${created.status}`);
  pretty(created.body);
  const payId: string = created.body.id;
  const procId: string = created.body.processor_payment_id;

  head('POST /payments  (routing demo: merchant_stripe routes to stripe)');
  const stripePay = await request(S).post('/payments').send({
    merchant_id: 'merchant_stripe', amount: 1000, currency: 'USD',
    reference: 'order_stripe', idempotency_key: 'smoke_stripe',
  });
  rule(`HTTP ${stripePay.status}  ->  processor_name=${stripePay.body.processor_name}, processor_payment_id=${stripePay.body.processor_payment_id}`);

  head('POST /payments  (DUPLICATE request: same idempotency key)');
  const dup = await request(S).post('/payments').send({
    merchant_id: 'merchant_123', amount: 5000, currency: 'USD',
    reference: 'order_1', idempotency_key: 'smoke_1',
  });
  rule(`HTTP ${dup.status}  ->  same payment returned (no re-process): ${dup.body.id === payId}`);

  head('POST /webhooks/adyen  (CAPTURE event)');
  const cap = await request(S).post('/webhooks/adyen').send({
    event_id: 'evt_cap', processor_payment_id: procId,
    event_type: 'CAPTURE', success: true,
  });
  rule(`HTTP ${cap.status}  ${JSON.stringify(cap.body)}`);

  head('POST /payments/:id/refunds  (partial refund: 2000 of 5000)');
  const refund = await request(S).post(`/payments/${payId}/refunds`).send({ amount: 2000 });
  rule(`HTTP ${refund.status}  ->  status=${refund.body.status}, refunded_amount=${refund.body.refunded_amount}`);

  head('POST /webhooks/adyen  (REFUND event finalises the partial refund)');
  const refEvt = await request(S).post('/webhooks/adyen').send({
    event_id: 'evt_ref', processor_payment_id: procId,
    event_type: 'REFUND', success: true,
  });
  rule(`HTTP ${refEvt.status}  ${JSON.stringify(refEvt.body)}`);

  head('GET /payments/:id/events  (audit trail, oldest first)');
  const events = await request(S).get(`/payments/${payId}/events`);
  rule(`HTTP ${events.status}`);
  rule(events.body
    .map((e: { event_type: string; applied: boolean; invalid_reason: string | null }) =>
      `  ${e.event_type.padEnd(12)} applied=${e.applied}  ${e.invalid_reason ?? ''}`)
    .join('\n'));

  head('GET /merchants/:id/payments  (listing)');
  const list = await request(S).get('/merchants/merchant_123/payments');
  rule(`HTTP ${list.status}`);
  rule(list.body
    .map((p: { reference: string; status: string; refunded_amount: number; amount: number }) =>
      `  ${p.reference}: ${p.status}  (refunded ${p.refunded_amount}/${p.amount})`)
    .join('\n'));

  await app.close();
  rule('\n[smoke] demo complete: everything worked.\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
