import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isPrismaError } from '../prisma/prisma.service';
import { ProcessorError } from '../processors/adyen.processor';
import { ProcessorRegistry } from '../processors/processor-registry';
import {
  IdempotencyInflightException,
  IdempotencyConflictException,
  NotFoundException,
  ProcessorException,
  RefundNotPossibleException,
} from '../common/exceptions';
import { isPaymentStatus } from './payment-status';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { CreateRefundDto } from './dto/create-refund.dto';

/**
 * Public response shape (snake_case to match the rest of the API; we store no
 * card data). Field names mirror the request/processor shapes for consistency.
 */
export interface PaymentResponse {
  id: string;
  merchant_id: string;
  amount: number;
  currency: string;
  reference: string;
  status: string;
  processor_name: string;
  processor_payment_id: string | null;
  refunded_amount: number;
  created_at: string;
  updated_at: string;
}

/** Input is a Prisma row (camelCase columns); output is the snake_case API. */
function toPaymentResponse(p: Prisma.PaymentGetPayload<{}>): PaymentResponse {
  return {
    id: p.id,
    merchant_id: p.merchantId,
    amount: p.amount,
    currency: p.currency,
    reference: p.reference,
    status: p.status,
    processor_name: p.processorName,
    processor_payment_id: p.processorPaymentId,
    refunded_amount: p.refundedAmount,
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
  };
}

/**
 * Audit-log response: the full history of processor events linked to a payment
 * (applied ones AND ones we stored but flagged: illegal transitions, unknown
 * types etc). Useful for debugging and support.
 */
export interface EventResponse {
  id: string;
  event_id: string;
  processor_name: string;
  processor_payment_id: string | null;
  event_type: string;
  success: boolean;
  reference: string | null;
  applied: boolean;
  invalid_reason: string | null;
  raw_payload: unknown; // parsed original event payload
  created_at: string;
}

/** Parse the JSON-stringified event payload back to an object (defensive). */
function parseRawPayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function toEventResponse(e: Prisma.ProcessorEventGetPayload<{}>): EventResponse {
  return {
    id: e.id,
    event_id: e.eventId,
    processor_name: e.processorName,
    processor_payment_id: e.processorPaymentId,
    event_type: e.eventType,
    success: e.success,
    reference: e.reference,
    applied: e.applied,
    invalid_reason: e.invalidReason,
    raw_payload: parseRawPayload(e.rawPayload),
    created_at: e.createdAt.toISOString(),
  };
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProcessorRegistry,
  ) {}

  // ----- Create -------------------------------------------------------------

  /**
   * Create a payment with idempotency.
   *
   * Flow:
   *   Tx1: insert IdempotencyRecord(in_progress) + Payment(created)
   *   --- processor call (outside any tx) ---
   *   Tx2: update Payment(authorized/failed + processorPaymentId) +
   *        IdempotencyRecord(completed)
   *
   * A processor failure is recorded as a terminal local `failed` state and the
   * idempotency record is marked `completed`, so a retry with the same key
   * replays the failed result rather than re-calling the processor (Stripe
   * behaviour; the merchant must use a new key to retry after a failure).
   */
  async create(dto: CreatePaymentDto): Promise<PaymentResponse> {
    // Fast path / replay handling.
    const existing = await this.prisma.idempotencyRecord.findUnique({
      where: {
        merchantId_idempotencyKey: {
          merchantId: dto.merchant_id,
          idempotencyKey: dto.idempotency_key,
        },
      },
    });
    if (existing) {
      if (existing.kind !== 'payment_create') {
        throw new IdempotencyConflictException(dto.idempotency_key);
      }
      if (existing.status === 'completed') {
        return this.fetchAndMap(existing.paymentId!);
      }
      throw new IdempotencyInflightException(dto.idempotency_key);
    }

    // Resolve the processor for this payment (the routing rule).
    const processor = this.registry.selectFor({ merchantId: dto.merchant_id });

    // Tx1: claim the idempotency key + create the local payment.
    let paymentId: string;
    let recordId: string;
    try {
      const claimed = await this.prisma.$transaction(async (tx) => {
        const record = await tx.idempotencyRecord.create({
          data: {
            merchantId: dto.merchant_id,
            idempotencyKey: dto.idempotency_key,
            kind: 'payment_create',
            status: 'in_progress',
          },
        });
        const payment = await tx.payment.create({
          data: {
            merchantId: dto.merchant_id,
            amount: dto.amount,
            currency: dto.currency,
            reference: dto.reference,
            status: 'created',
            processorName: processor.name,
            processorPaymentId: null,
          },
        });
        return { record, payment };
      });
      paymentId = claimed.payment.id;
      recordId = claimed.record.id;
    } catch (e) {
      // Concurrent claim of the same key -> the other request won the race.
      if (isPrismaError(e, 'P2002')) {
        throw new IdempotencyInflightException(dto.idempotency_key);
      }
      throw e;
    }

    // --- Processor call (outside tx) ---
    try {
      const result = await processor.createPayment({
        merchantId: dto.merchant_id,
        amount: dto.amount,
        currency: dto.currency,
        reference: dto.reference,
      });

      // Tx2: persist authorised state + complete the idempotency record.
      const updated = await this.prisma.payment.update({
        where: { id: paymentId },
        data: {
          status: result.authorised ? 'authorized' : 'failed',
          processorPaymentId: result.processorPaymentId,
        },
      });
      await this.prisma.idempotencyRecord.update({
        where: { id: recordId },
        data: { status: 'completed', paymentId: paymentId },
      });
      return toPaymentResponse(updated);
    } catch (e) {
      if (e instanceof ProcessorError) {
        this.logger.warn(
          `processor create failed for payment ${paymentId}: ${e.message}`,
        );
        const updated = await this.prisma.payment.update({
          where: { id: paymentId },
          data: { status: 'failed' },
        });
        await this.prisma.idempotencyRecord.update({
          where: { id: recordId },
          data: { status: 'completed', paymentId: paymentId },
        });
        return toPaymentResponse(updated);
      }
      // Unexpected processor error -> surface as 502; record stays in_progress.
      throw new ProcessorException('createPayment', e);
    }
  }

  // ----- Refund -------------------------------------------------------------

  /**
   * Refund a captured payment (supports partial refunds; one refund may be
   * in-flight at a time).
   *
   * Persist-then-call flow (so a REFUND webhook always finds a pending Refund
   * row to complete):
   *   Tx1: IdempotencyRecord(in_progress) + Refund(pending) +
   *        Payment captured -> refund_pending (guarded `updateMany`)
   *   --- processor refund call (outside tx) ---
   *   Tx2: store processorRefundId + IdempotencyRecord(completed)
   *
   * On processor failure we roll back: Payment refund_pending -> captured and
   * mark the Refund `failed`.
   */
  async refund(
    paymentId: string,
    dto: CreateRefundDto,
  ): Promise<PaymentResponse> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) {
      throw new NotFoundException('Payment', paymentId);
    }

    // Idempotency for refunds (optional key).
    if (dto.idempotency_key) {
      const existing = await this.prisma.idempotencyRecord.findUnique({
        where: {
          merchantId_idempotencyKey: {
            merchantId: payment.merchantId,
            idempotencyKey: dto.idempotency_key,
          },
        },
      });
      if (existing) {
        if (existing.kind !== 'refund') {
          throw new IdempotencyConflictException(dto.idempotency_key);
        }
        if (existing.paymentId && existing.paymentId !== paymentId) {
          throw new IdempotencyConflictException(dto.idempotency_key);
        }
        if (existing.status === 'completed') {
          return this.fetchAndMap(paymentId);
        }
        throw new IdempotencyInflightException(dto.idempotency_key);
      }
    }

    // Refundability + amount validation.
    if (payment.status === 'refund_pending') {
      throw new RefundNotPossibleException(
        payment.status,
        'a refund is already in flight for this payment',
      );
    }
    if (payment.status !== 'captured') {
      throw new RefundNotPossibleException(payment.status);
    }
    const remaining = payment.amount - payment.refundedAmount;
    if (remaining <= 0) {
      throw new RefundNotPossibleException(
        payment.status,
        'payment has no remaining refundable amount',
      );
    }
    const refundAmount = dto.amount ?? remaining;
    if (refundAmount > remaining) {
      throw new RefundNotPossibleException(
        payment.status,
        `refund amount ${refundAmount} exceeds remaining ${remaining}`,
      );
    }

    // Tx1: persist the in-flight refund.
    let recordId: string | undefined;
    let refundRowId: string;
    const claimed = await this.prisma.$transaction(async (tx) => {
      let recId: string | undefined;
      if (dto.idempotency_key) {
        try {
          const rec = await tx.idempotencyRecord.create({
            data: {
              merchantId: payment.merchantId,
              idempotencyKey: dto.idempotency_key,
              kind: 'refund',
              status: 'in_progress',
              paymentId,
            },
          });
          recId = rec.id;
        } catch (e) {
          if (isPrismaError(e, 'P2002')) {
            throw new IdempotencyInflightException(dto.idempotency_key);
          }
          throw e;
        }
      }
      // Guarded transition: only succeeds if still `captured`.
      const upd = await tx.payment.updateMany({
        where: { id: paymentId, status: 'captured' },
        data: { status: 'refund_pending' },
      });
      if (upd.count !== 1) {
        // Someone else moved the state concurrently.
        throw new IdempotencyInflightException(dto.idempotency_key ?? paymentId);
      }
      const refund = await tx.refund.create({
        data: { paymentId, amount: refundAmount, status: 'pending' },
      });
      return { recId, refund };
    });
    recordId = claimed.recId;
    refundRowId = claimed.refund.id;

    // --- Processor refund call (outside tx) ---
    // Bind to the SAME processor that created the payment (not the routing rule).
    const processor = this.registry.get(payment.processorName);
    if (!processor) {
      throw new ProcessorException(
        'refundPayment',
        new Error(`no processor registered for '${payment.processorName}'`),
      );
    }
    try {
      const result = await processor.refundPayment({
        processorPaymentId: payment.processorPaymentId!,
        amount: refundAmount,
      });
      await this.prisma.refund.update({
        where: { id: refundRowId },
        data: { processorRefundId: result.processorRefundId },
      });
      if (recordId) {
        await this.prisma.idempotencyRecord.update({
          where: { id: recordId },
          data: { status: 'completed' },
        });
      }
      return this.fetchAndMap(paymentId);
    } catch (e) {
      if (e instanceof ProcessorError) {
        this.logger.warn(
          `processor refund failed for payment ${paymentId}: ${e.message}`,
        );
        // Roll back to captured so the merchant can retry.
        await this.prisma.$transaction(async (tx) => {
          await tx.payment.updateMany({
            where: { id: paymentId, status: 'refund_pending' },
            data: { status: 'captured' },
          });
          await tx.refund.update({
            where: { id: refundRowId },
            data: { status: 'failed' },
          });
        });
        if (recordId) {
          await this.prisma.idempotencyRecord.update({
            where: { id: recordId },
            data: { status: 'completed' },
          });
        }
        return this.fetchAndMap(paymentId);
      }
      throw new ProcessorException('refundPayment', e);
    }
  }

  // ----- Listing ------------------------------------------------------------

  async listByMerchant(merchantId: string): Promise<PaymentResponse[]> {
    const payments = await this.prisma.payment.findMany({
      where: { merchantId },
      orderBy: { createdAt: 'desc' },
    });
    return payments.map(toPaymentResponse);
  }

  // ----- Event history (audit log) -----------------------------------------

  /**
   * Returns every processor event linked to a payment, oldest first. The
   * audit trail for support/debugging. Includes both applied events and ones we
   * stored but flagged (illegal transition, unknown type etc). Events whose
   * payment could not be matched are not linked to any payment and so never
   * appear here.
   */
  async listEvents(paymentId: string): Promise<EventResponse[]> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) {
      throw new NotFoundException('Payment', paymentId);
    }
    const events = await this.prisma.processorEvent.findMany({
      where: { paymentId },
      orderBy: { createdAt: 'asc' },
    });
    return events.map(toEventResponse);
  }

  // ----- Helpers ------------------------------------------------------------

  private async fetchAndMap(id: string): Promise<PaymentResponse> {
    const p = await this.prisma.payment.findUnique({ where: { id } });
    if (!p) throw new NotFoundException('Payment', id);
    if (!isPaymentStatus(p.status)) {
      // Defensive: should never happen given how we write statuses.
      throw new ProcessorException('loadPayment', new Error(`unknown status ${p.status}`));
    }
    return toPaymentResponse(p);
  }
}
