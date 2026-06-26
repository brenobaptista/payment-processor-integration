/**
 * Payment lifecycle.
 *
 *   created        : local record exists before/during the processor call
 *   authorized     : processor authorised the payment (set synchronously on
 *                    create, or via an AUTHORISATION webhook)
 *   failed         : authorisation failed / processor rejected the payment
 *   captured       : captured/settled at the processor
 *   refund_pending : a refund request has been sent, awaiting webhook
 *   refunded       : fully refunded (partial refunds return to `captured`)
 */
export type PaymentStatus =
  | 'created'
  | 'authorized'
  | 'failed'
  | 'captured'
  | 'refund_pending'
  | 'refunded';

export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'created',
  'authorized',
  'failed',
  'captured',
  'refund_pending',
  'refunded',
] as const;

export function isPaymentStatus(value: string): value is PaymentStatus {
  return (PAYMENT_STATUSES as readonly string[]).includes(value);
}

/**
 * Allowed *different-state* transitions. The webhook handler also treats a
 * same-state event (e.g. AUTHORISATION arriving on an already-`authorized`
 * payment) as an idempotent success rather than consulting this table.
 *
 * `captured -> refunded` and `refund_pending -> captured` exist for the
 * partial-refund webhook path (see WebhooksService) and as a safety net for
 * the refund-request / REFUND-webhook race.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  created: ['authorized', 'failed'],
  authorized: ['captured'],
  failed: [],
  captured: ['refund_pending', 'refunded'],
  refund_pending: ['captured', 'refunded'],
  refunded: [],
};

export function isAllowedTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Processor event types we understand. */
export type SupportedEventType = 'AUTHORISATION' | 'CAPTURE' | 'REFUND';

/**
 * Maps a processor event to the local status it implies, or null if the event
 * type/success combination is not modelled (the event is stored but flagged).
 */
export function resolveTargetStatus(
  eventType: string,
  success: boolean,
): PaymentStatus | null {
  switch (eventType) {
    case 'AUTHORISATION':
      return success ? 'authorized' : 'failed';
    case 'CAPTURE':
      return success ? 'captured' : null; // capture failures are not modelled
    case 'REFUND':
      return success ? 'refunded' : null; // refund failures keep refund_pending
    default:
      return null;
  }
}

/** Refund row statuses (Refund.status column). */
export type RefundStatus = 'pending' | 'completed' | 'failed';

/** Idempotency record statuses + kinds. */
export type IdempotencyStatus = 'in_progress' | 'completed';
export type IdempotencyKind = 'payment_create' | 'refund';
