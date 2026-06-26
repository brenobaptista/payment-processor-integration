import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Min } from 'class-validator';

/**
 * POST /payments/:id/refunds body (snake_case to match the rest of the API).
 * `amount` is optional and defaults to the remaining refundable amount (partial
 * refunds are supported). `idempotency_key` makes retries safe against
 * double-refund.
 */
export class CreateRefundDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  amount?: number;

  @IsOptional()
  @IsString()
  idempotency_key?: string;
}
