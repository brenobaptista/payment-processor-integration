import { Body, Controller, Headers, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { ProcessorWebhookDto } from './dto/processor-webhook.dto';
import { WebhooksService } from './webhooks.service';

@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(private readonly webhooks: WebhooksService) {}

  /**
   * Receive a processor webhook event. The `:processorName` path segment
   * identifies which processor the event came from (each processor gets its own
   * inbound URL, e.g. `/webhooks/adyen`, `/webhooks/stripe`).
   *
   * Returns 200 for any well-shaped event (even invalid ones) so the processor
   * stops retrying. Where a real Adyen HMAC signature would be verified with a
   * constant-time comparison against the `hmacsignature` header is marked below
   * (see README, "Where would the real Adyen API call live?").
   */
  @Post(':processorName')
  @HttpCode(HttpStatus.OK)
  async receive(
    @Param('processorName') processorName: string,
    @Body() dto: ProcessorWebhookDto,
    @Headers('hmacsignature') _hmac: string | undefined,
  ): Promise<{ ok: boolean }> {
    // TODO(production): verify processor HMAC signature here (constant-time).
    // We trust the body here since there is no shared secret.
    const result = await this.webhooks.handle(dto, processorName);
    this.logger.log(
      `${processorName} event ${dto.event_id} (${dto.event_type}) duplicate=${result.duplicate}`,
    );
    return { ok: result.ok };
  }
}
