import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { CreateRefundDto } from './dto/create-refund.dto';
import {
  EventResponse,
  PaymentResponse,
  PaymentsService,
} from './payments.service';

@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /** Create a payment (idempotent on merchantId + idempotencyKey). */
  @Post('payments')
  create(@Body() dto: CreatePaymentDto): Promise<PaymentResponse> {
    return this.payments.create(dto);
  }

  /** Refund a captured payment (partial supported; idempotent on optional key). */
  @Post('payments/:paymentId/refunds')
  refund(
    @Param('paymentId') paymentId: string,
    @Body() dto: CreateRefundDto,
  ): Promise<PaymentResponse> {
    return this.payments.refund(paymentId, dto);
  }

  /** List all payments for a merchant, newest first. */
  @Get('merchants/:merchantId/payments')
  list(
    @Param('merchantId') merchantId: string,
  ): Promise<PaymentResponse[]> {
    return this.payments.listByMerchant(merchantId);
  }

  /** Audit log: every processor event linked to a payment, oldest first. */
  @Get('payments/:paymentId/events')
  events(
    @Param('paymentId') paymentId: string,
  ): Promise<EventResponse[]> {
    return this.payments.listEvents(paymentId);
  }
}
