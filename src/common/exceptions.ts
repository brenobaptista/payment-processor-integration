import { HttpException, HttpStatus } from '@nestjs/common';

/** Stable error envelope returned by all handled errors. */
export interface ErrorEnvelope {
  error: string;
  message: string;
  details?: unknown;
}

/** 404: payment (or other resource) not found. */
export class NotFoundException extends HttpException {
  constructor(resource: string, id: string) {
    const body: ErrorEnvelope = {
      error: 'not_found',
      message: `${resource} not found: ${id}`,
    };
    super(body, HttpStatus.NOT_FOUND);
  }
}

/** 409: idempotency key reused with a different request body. */
export class IdempotencyConflictException extends HttpException {
  constructor(idempotencyKey: string) {
    const body: ErrorEnvelope = {
      error: 'idempotency_key_reused',
      message: `idempotency key '${idempotencyKey}' was already used with a different request body`,
    };
    super(body, HttpStatus.CONFLICT);
  }
}

/** 409: a request with this idempotency key is already in flight. */
export class IdempotencyInflightException extends HttpException {
  constructor(idempotencyKey: string) {
    const body: ErrorEnvelope = {
      error: 'idempotency_inflight',
      message: `a request with idempotency key '${idempotencyKey}' is already being processed`,
    };
    super(body, HttpStatus.CONFLICT);
  }
}

/** 422: payment is not in a refundable state. */
export class RefundNotPossibleException extends HttpException {
  constructor(currentStatus: string, reason?: string) {
    const body: ErrorEnvelope = {
      error: 'refund_not_possible',
      message:
        reason ??
        `payment cannot be refunded in its current state '${currentStatus}'`,
      details: { currentStatus },
    };
    super(body, HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

/** 502: unexpected processor error we could not map to a normal outcome. */
export class ProcessorException extends HttpException {
  constructor(stage: string, cause: unknown) {
    const body: ErrorEnvelope = {
      error: 'processor_error',
      message: `processor '${stage}' call failed`,
      details: { cause: (cause as Error)?.message ?? String(cause) },
    };
    super(body, HttpStatus.BAD_GATEWAY);
  }
}
