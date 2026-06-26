import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Thin wrapper around PrismaClient that connects on app boot and disconnects
 * on shutdown. Global (see PrismaModule) so feature modules don't re-import.
 *
 * WAL journal mode is enabled for better read/write concurrency on SQLite,
 * important since create/refund/webhook paths can overlap. (SQLite still
 * serialises writers; our correctness relies on unique constraints and
 * `updateMany` row guards, not row-level locks).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit(): Promise<void> {
    await this.$connect();
    try {
      // PRAGMA returns a row, so use queryRaw (executeRaw forbids results).
      const row = await this.$queryRawUnsafe<{ journal_mode: string }[]>(
        'PRAGMA journal_mode=WAL;',
      );
      this.logger.log(`SQLite journal mode: ${row[0]?.journal_mode ?? 'unknown'}`);
    } catch (err) {
      this.logger.warn(`Could not enable WAL: ${(err as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}

/**
 * True for any Prisma known error (e.g. P2002 unique-constraint violation).
 * Used across services instead of fragile string matching.
 */
export function isPrismaError(
  e: unknown,
  code?: string,
): e is Prisma.PrismaClientKnownRequestError {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError &&
    (code === undefined || e.code === code)
  );
}
