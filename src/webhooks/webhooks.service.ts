import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isPrismaError, PrismaService } from '../prisma/prisma.service';
import {
  isAllowedTransition,
  isPaymentStatus,
  resolveTargetStatus,
} from '../payments/payment-status';
import { ProcessorWebhookDto } from './dto/processor-webhook.dto';

export interface WebhookResult {
  ok: boolean;
  /** True if this event was a duplicate of one we'd already received. */
  duplicate: boolean;
}

/** Subset of a ProcessorEvent update used to record an event's outcome. */
type EventPatch = {
  applied?: boolean;
  invalidReason?: string | null;
  paymentId?: string;
};

/**
 * Handles processor webhook events.
 *
 * The event insert and any payment state change happen in ONE transaction, so
 * we can never persist an event without also persisting its effect (or its
 * `invalidReason`). Deduplication relies on the `(processorName, eventId)`
 * unique constraint: a duplicate aborts the tx with P2002, which we swallow and
 * respond 200.
 *
 * The endpoint always returns 200 for well-shaped events, even invalid ones, so
 * the processor stops retrying. Invalid/out-of-order events are stored with
 * `applied=false` and a human-readable `invalidReason` for support.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(private readonly prisma: PrismaService) {}

  async handle(dto: ProcessorWebhookDto, processorName: string): Promise<WebhookResult> {
    try {
      await this.prisma.$transaction(async (tx) => {
        // 1. Insert the event (dedup via (processorName, eventId) unique key).
        const event = await tx.processorEvent.create({
          data: {
            eventId: dto.event_id,
            processorName,
            processorPaymentId: dto.processor_payment_id,
            eventType: dto.event_type,
            success: dto.success,
            reference: dto.reference ?? null,
            rawPayload: JSON.stringify(dto),
            applied: false,
          },
        });
        // Record the outcome of `event` (applied + invalid_reason + payment link).
        const mark = (patch: EventPatch) =>
          tx.processorEvent.update({ where: { id: event.id }, data: patch });

        // 2. Resolve the payment by (processorName, processorPaymentId).
        const payment = await tx.payment.findUnique({
          where: {
            processorName_processorPaymentId: {
              processorName,
              processorPaymentId: dto.processor_payment_id,
            },
          },
        });
        if (!payment) {
          await mark({ invalidReason: 'payment_not_found' });
          return;
        }
        if (!isPaymentStatus(payment.status)) {
          await mark({
            paymentId: payment.id,
            invalidReason: `unknown_status:${payment.status}`,
          });
          return;
        }

        // 3. Bespoke REFUND handling (partial refunds + one-in-flight rule).
        if (dto.event_type === 'REFUND' && dto.success) {
          await this.applyRefundEvent(tx, mark, payment);
          return;
        }

        // 4. Generic AUTHORISATION / CAPTURE handling.
        await this.applyGenericEvent(tx, mark, payment, dto);
      });
      return { ok: true, duplicate: false };
    } catch (e) {
      if (isPrismaError(e, 'P2002')) {
        // Duplicate event_id: already processed (or being processed elsewhere).
        return { ok: true, duplicate: true };
      }
      throw e;
    }
  }

  /**
   * REFUND success. Completes the single pending Refund row (one-in-flight
   * rule). If the new refunded total reaches the captured amount -> `refunded`,
   * otherwise back to `captured` so further partial refunds are possible.
   * Guarded `updateMany` on `{id, status:'refund_pending'}` makes the state
   * change concurrency-safe.
   */
  private async applyRefundEvent(
    tx: Prisma.TransactionClient,
    mark: (patch: EventPatch) => Promise<unknown>,
    payment: Prisma.PaymentGetPayload<{}>,
  ): Promise<void> {
    const pending = await tx.refund.findFirst({
      where: { paymentId: payment.id, status: 'pending' },
      orderBy: { createdAt: 'asc' },
    });

    if (!pending) {
      // Orphan refund event (e.g. arrived before our refund Tx committed, or a
      // processor-driven refund we didn't initiate). Don't guess the amount.
      await mark({
        paymentId: payment.id,
        invalidReason: 'refund_without_pending_record',
      });
      this.logger.warn(
        `REFUND event for payment ${payment.id} had no pending refund row`,
      );
      return;
    }

    const newTotal = payment.refundedAmount + pending.amount;
    const newStatus = newTotal >= payment.amount ? 'refunded' : 'captured';

    const upd = await tx.payment.updateMany({
      where: { id: payment.id, status: 'refund_pending' },
      data: { status: newStatus, refundedAmount: newTotal },
    });

    if (upd.count !== 1) {
      // State moved under us; flag for reconciliation rather than guessing.
      await mark({
        paymentId: payment.id,
        invalidReason: `concurrent_state_change:${payment.status}`,
      });
      return;
    }

    await tx.refund.update({
      where: { id: pending.id },
      data: { status: 'completed' },
    });
    await mark({ applied: true, paymentId: payment.id });
  }

  /**
   * AUTHORISATION / CAPTURE. Same-state events are idempotent successes; legal
   * different-state transitions are applied with a guarded `updateMany`;
   * illegal transitions and unknown event types are flagged.
   */
  private async applyGenericEvent(
    tx: Prisma.TransactionClient,
    mark: (patch: EventPatch) => Promise<unknown>,
    payment: Prisma.PaymentGetPayload<{}>,
    dto: ProcessorWebhookDto,
  ): Promise<void> {
    const target = resolveTargetStatus(dto.event_type, dto.success);
    if (!target) {
      await mark({
        paymentId: payment.id,
        invalidReason: `unsupported_event_type:${dto.event_type}`,
      });
      return;
    }

    // Idempotent: already in the target state.
    if (payment.status === target) {
      await mark({
        applied: true,
        paymentId: payment.id,
        invalidReason: 'already_in_target_state',
      });
      return;
    }

    if (!isPaymentStatus(payment.status) || !isAllowedTransition(payment.status, target)) {
      await mark({
        paymentId: payment.id,
        invalidReason: `illegal_transition:${payment.status}->${target}`,
      });
      this.logger.warn(
        `illegal transition ${payment.status}->${target} for payment ${payment.id}`,
      );
      return;
    }

    const upd = await tx.payment.updateMany({
      where: { id: payment.id, status: payment.status },
      data: { status: target },
    });

    await mark({
      applied: upd.count === 1,
      paymentId: payment.id,
      invalidReason: upd.count === 1 ? null : 'concurrent_state_change',
    });
  }
}
