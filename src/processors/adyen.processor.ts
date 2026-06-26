import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  CreatePaymentInput,
  CreatePaymentResult,
  PaymentProcessor,
  RefundPaymentInput,
  RefundPaymentResult,
} from './payment-processor';

/**
 * Error thrown by a processor to signal a processor-side business failure
 * (e.g. authorisation declined, refund rejected). Services translate this into
 * a terminal local `failed` state; unexpected errors become a 502 instead.
 */
export class ProcessorError extends Error {
  constructor(
    public readonly stage: 'create' | 'refund',
    message: string,
  ) {
    super(message);
    this.name = 'ProcessorError';
  }
}

/**
 * Adyen processor adapter. The bodies are mocked (synthetic references, no HTTP)
 * so the service runs without a merchant account; a production build replaces
 * `createPayment`/`refundPayment` with real calls to
 * `https://checkout-test.adyen.com/v68/payments` etc. Nothing else in the
 * codebase changes.
 */
@Injectable()
export class AdyenProcessor implements PaymentProcessor {
  readonly name = 'adyen';
  private readonly logger = new Logger(AdyenProcessor.name);

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const processorPaymentId = `${input.reference}__${randomUUID()}`;
    this.logger.log(`createPayment -> ${processorPaymentId}`);
    return { processorPaymentId, authorised: true };
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    const processorRefundId = `rfd_${randomUUID()}`;
    this.logger.log(
      `refundPayment ${input.processorPaymentId} (${input.amount}) -> ${processorRefundId}`,
    );
    return { processorRefundId };
  }
}
