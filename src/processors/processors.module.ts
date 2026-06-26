import { Module } from '@nestjs/common';
import { AdyenProcessor } from './adyen.processor';
import { StripeProcessor } from './stripe.processor';
import { ProcessorRegistry } from './processor-registry';

/**
 * Registers every processor and the registry that routes between them. The rest
 * of the app depends only on `ProcessorRegistry`, never on a concrete processor.
 *
 * To add a third processor: implement `PaymentProcessor`, add it to `providers`
 * and to the `ProcessorRegistry` constructor, and (optionally) add a routing
 * entry in `processor-registry.ts`.
 */
@Module({
  providers: [AdyenProcessor, StripeProcessor, ProcessorRegistry],
  exports: [ProcessorRegistry],
})
export class ProcessorsModule {}
