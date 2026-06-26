/**
 * Processor abstraction. The rest of the system depends only on this interface,
 * so swapping `AdyenProcessor`/`StripeProcessor` (which are mocked) for real
 * adapters is a drop-in change wired through the `ProcessorRegistry` (DI).
 *
 * NOTE: processor calls are network I/O and must NEVER run inside a Prisma
 * transaction; services open short txs around persistence only.
 */

export interface CreatePaymentInput {
  merchantId: string;
  amount: number; // minor units
  currency: string;
  reference: string;
}

export interface CreatePaymentResult {
  processorPaymentId: string;
  /** Whether the processor synchronously authorised the payment. */
  authorised: boolean;
}

export interface RefundPaymentInput {
  processorPaymentId: string;
  amount: number; // minor units
}

export interface RefundPaymentResult {
  processorRefundId: string;
}

export interface PaymentProcessor {
  readonly name: string;
  createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult>;
  refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult>;
}
