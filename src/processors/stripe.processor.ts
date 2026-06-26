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
 * Stripe processor adapter (mocked), used to demonstrate that the system routes
 * to multiple processors (see `ProcessorRegistry`). Generates Stripe-shaped ids
 * (`pi_…` / `re_…`). A production build replaces the bodies with real calls to
 * `https://api.stripe.com/v1/charges`/`/v1/refunds`.
 *
 * Like `AdyenProcessor`, it shares the simplified webhook event shape
 * (`ProcessorWebhookDto`); a production Stripe integration would add a thin
 * normaliser mapping Stripe's event shape into ours.
 */
@Injectable()
export class StripeProcessor implements PaymentProcessor {
  readonly name = 'stripe';
  private readonly logger = new Logger(StripeProcessor.name);

  async createPayment(_input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const processorPaymentId = `pi_${randomUUID()}`;
    this.logger.log(`createPayment -> ${processorPaymentId}`);
    return { processorPaymentId, authorised: true };
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
    const processorRefundId = `re_${randomUUID()}`;
    this.logger.log(
      `refundPayment ${input.processorPaymentId} (${input.amount}) -> ${processorRefundId}`,
    );
    return { processorRefundId };
  }
}
