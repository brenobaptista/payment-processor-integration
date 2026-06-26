import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ErrorEnvelope } from './exceptions';

/**
 * Global filter that converts every thrown error into our stable
 * `{ error, message, details? }` envelope with a sensible HTTP status.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: ErrorEnvelope = {
      error: 'internal_error',
      message: 'unexpected error',
    };

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const payload = exception.getResponse();
      body =
        typeof payload === 'string'
          ? { error: 'error', message: payload }
          : (payload as ErrorEnvelope);
      // class-validator produces { statusCode, message: [], error: 'Bad Request' }
      const messages = (body as unknown as Record<string, unknown>).message;
      if (Array.isArray(messages)) {
        body = {
          error: 'validation_error',
          message: 'request validation failed',
          details: messages,
        };
      }
    } else if (exception instanceof Error) {
      body = { error: 'internal_error', message: exception.message };
    }

    if (status >= 500) {
      this.logger.error(
        `${req.method} ${req.url} -> ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    res.status(status).json(body);
  }
}
