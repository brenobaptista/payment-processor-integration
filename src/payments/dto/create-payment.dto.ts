import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, Matches, Min } from 'class-validator';

/**
 * POST /payments body. Field names match the processor's sample shape
 * verbatim (snake_case). Amounts are integer minor units (e.g. cents).
 *
 * Properties use the definite-assignment assertion (`!`) because they are
 * populated at runtime by Nest's ValidationPipe / class-transformer, not via a
 * constructor.
 */
export class CreatePaymentDto {
  @IsString()
  @IsNotEmpty()
  merchant_id!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  amount!: number;

  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a 3-letter ISO 4217 code' })
  currency!: string;

  @IsString()
  @IsNotEmpty()
  reference!: string;

  @IsString()
  @IsNotEmpty()
  idempotency_key!: string;
}
