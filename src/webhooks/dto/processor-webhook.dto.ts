import { Type } from 'class-transformer';
import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

/**
 * Adyen webhook event. Property names are intentionally snake_case to match the
 * processor's wire format (validated as-is, no transform).
 *
 * Required properties use the definite-assignment assertion (`!`) because they
 * are populated at runtime by Nest's ValidationPipe / class-transformer, not
 * via a constructor.
 */
export class ProcessorWebhookDto {
  @IsString()
  @IsNotEmpty()
  event_id!: string;

  @IsString()
  @IsNotEmpty()
  processor_payment_id!: string;

  @IsString()
  @IsNotEmpty()
  event_type!: string;

  @Type(() => Boolean)
  @IsBoolean()
  success!: boolean;

  @IsOptional()
  @IsString()
  reference?: string;
}
