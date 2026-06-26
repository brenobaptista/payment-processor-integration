import { Injectable } from '@nestjs/common';
import { AdyenProcessor } from './adyen.processor';
import { StripeProcessor } from './stripe.processor';
import { PaymentProcessor } from './payment-processor';

/**
 * Merchant-based routing for new payments (demo). A real system would source
 * this from merchant config. Unlisted merchants fall back to `adyen`.
 */
const MERCHANT_ROUTING: Readonly<Record<string, string>> = {
  merchant_stripe: 'stripe',
};

/**
 * Knows about every processor and how to pick one for a new payment.
 *
 * - `selectFor({ merchantId })` applies the routing rule (used on create).
 * - `get(name)` resolves the processor that created a payment (used on refund
 *   and by anything that must talk to the SAME processor that handled create).
 *
 * Adding a third processor means: implement `PaymentProcessor`, register it in
 * `ProcessorsModule`, and add an entry to `MERCHANT_ROUTING` if it should be
 * selectable by routing.
 */
@Injectable()
export class ProcessorRegistry {
  private readonly byName: ReadonlyMap<string, PaymentProcessor>;
  private readonly default: PaymentProcessor;

  constructor(adyen: AdyenProcessor, stripe: StripeProcessor) {
    this.byName = new Map<string, PaymentProcessor>([
      [adyen.name, adyen],
      [stripe.name, stripe],
    ]);
    this.default = adyen;
  }

  /** Resolve the processor for a brand-new payment (the routing rule). */
  selectFor(input: { merchantId: string }): PaymentProcessor {
    const routed = MERCHANT_ROUTING[input.merchantId];
    return (routed && this.byName.get(routed)) || this.default;
  }

  /** Resolve the processor that owns an existing payment (by stored name). */
  get(name: string): PaymentProcessor | undefined {
    return this.byName.get(name);
  }
}
